#!/usr/bin/env node
// Copies the Postiz provider files listed in postiz.lock.json — and every
// Postiz-internal file they import, transitively — into vendor/postiz,
// byte for byte, at the pinned commit. Never edit upstream/vendor/: change the lock
// (sha/tag/providers) and re-run `npm run sync`.
//
//   npm run sync                 # re-vendor the pinned sha
//   npm run sync -- --tag v2.27.0  # move the pin to a release tag, then vendor
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, cpSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const lockPath = join(root, 'upstream', 'postiz.lock.json');
const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
const cache = join(root, '.cache', 'postiz');
const vendor = join(root, 'upstream', 'vendor', 'postiz');
const git = (...a) => execFileSync('git', ['-C', cache, ...a], { encoding: 'utf8' }).trim();

const tagArg = process.argv.indexOf('--tag');
if (!existsSync(join(cache, '.git'))) {
  mkdirSync(cache, { recursive: true });
  execFileSync('git', ['init', '-q', cache]);
  git('remote', 'add', 'origin', lock.repo);
}
if (tagArg > -1) {
  const tag = process.argv[tagArg + 1];
  git('fetch', '-q', '--depth', '1', 'origin', 'tag', tag);
  lock.tag = tag;
  lock.sha = git('rev-list', '-n1', tag);
} else {
  git('fetch', '-q', '--depth', '1', 'origin', lock.sha);
}
git('checkout', '-q', '--force', lock.sha);

// Postiz's own tsconfig path aliases (tsconfig.base.json)
const ALIASES = {
  '@gitroom/nestjs-libraries/': 'libraries/nestjs-libraries/src/',
  '@gitroom/helpers/': 'libraries/helpers/src/',
};
const SOCIAL = 'libraries/nestjs-libraries/src/integrations/social/';

const resolveFile = (p) => {
  for (const c of [p, `${p}.ts`, `${p}.tsx`, join(p, 'index.ts')]) {
    if (existsSync(join(cache, c)) && statSync(join(cache, c)).isFile()) return c;
  }
  throw new Error(`sync: cannot resolve ${p}`);
};

const importRe = /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm;

/** A file's Postiz-internal imports (as paths) and npm packages. */
function importsOf(file) {
  const out = { files: [], deps: [] };
  const src = readFileSync(join(cache, file), 'utf8');
  for (const m of src.matchAll(importRe)) {
    const spec = m[1] || m[2] || m[3];
    const alias = Object.keys(ALIASES).find((a) => spec.startsWith(a));
    if (alias) out.files.push(ALIASES[alias] + spec.slice(alias.length));
    else if (spec.startsWith('.')) out.files.push(relative(cache, resolve(cache, dirname(file), spec)));
    else if (spec.startsWith('@gitroom/')) throw new Error(`sync: unknown alias ${spec} in ${file}`);
    else out.deps.push(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
  }
  return out;
}

const providerFile = (p) => `${SOCIAL}${p}.provider.ts`;
const files = new Set();
const npm = new Set();
const queue = lock.providers.map(providerFile);
while (queue.length) {
  const file = resolveFile(queue.shift());
  if (files.has(file)) continue;
  files.add(file);
  const { files: more, deps } = importsOf(file);
  queue.push(...more);
  deps.forEach((d) => npm.add(d));
}

// Vendored files that tsconfig.json "paths" replace with a shim: neither they
// nor what only they import is bundled.
const tsconfig = readFileSync(join(root, 'tsconfig.json'), 'utf8');
const shimmedFile = (f) => Object.keys(ALIASES).some((a) => f.startsWith(ALIASES[a]) && tsconfig.includes(`"${a}${f.slice(ALIASES[a].length).replace(/\.ts$/, '')}"`));

/** The npm packages a Worker bundles, starting from its providers. */
function bundledDeps(providers) {
  const seen = new Set();
  const deps = new Set();
  const q = providers.map(providerFile);
  while (q.length) {
    const file = resolveFile(q.shift());
    if (seen.has(file) || shimmedFile(file)) continue;
    seen.add(file);
    const { files: more, deps: d } = importsOf(file);
    q.push(...more);
    d.forEach((x) => deps.add(x));
  }
  return deps;
}

rmSync(vendor, { recursive: true, force: true });
for (const f of files) {
  mkdirSync(dirname(join(vendor, f)), { recursive: true });
  cpSync(join(cache, f), join(vendor, f));
}
cpSync(join(cache, 'LICENSE'), join(vendor, 'LICENSE'));

const builtin = (s) => s.startsWith('node:') || ['fs', 'path', 'stream', 'crypto', 'url', 'util', 'buffer', 'events', 'http', 'https', 'net', 'dns', 'os'].includes(s);
const manifest = {
  repo: lock.repo,
  tag: lock.tag,
  sha: lock.sha,
  files: [...files].sort(),
  npmImports: [...npm].filter((s) => !builtin(s)).sort(),
  nodeImports: [...npm].filter(builtin).sort(),
};
writeFileSync(join(vendor, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');

// Every npm import must be either installed or shimmed, for each Worker on
// its own: the self-host edition (wrangler.jsonc; providers not marked
// engineOnly in the lock) and the engine (engine/wrangler.jsonc; all of them).
// A new upstream dependency fails here instead of at runtime.
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const read = (f) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
const workers = [
  { name: 'self-host', config: 'wrangler.jsonc', providers: lock.providers.filter((p) => !(lock.engineOnly || []).includes(p)) },
  { name: 'engine', config: 'engine/wrangler.jsonc', providers: lock.providers },
];
console.log(`postiz ${lock.tag} @ ${lock.sha.slice(0, 7)}: ${files.size} files vendored`);
let failed = false;
for (const w of workers) {
  if (!existsSync(join(root, w.config))) continue;
  const shims = read(w.config) + tsconfig;
  const missing = [...bundledDeps(w.providers)].filter(
    (d) => !builtin(d) && !(pkg.dependencies || {})[d] && !shims.includes(`"${d}"`)
  );
  if (missing.length) {
    console.error(`sync: new upstream dependencies need installing or shimming for the ${w.name} Worker (${w.config}): ${missing.join(', ')}`);
    failed = true;
  }
}
if (failed) process.exit(1);
