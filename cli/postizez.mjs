#!/usr/bin/env node
// postizez — set up, connect and drive a postizEZ deployment. No dependencies
// beyond Node 18+ (setup also uses this repo's wrangler).
//
// Setup (needs CLOUDFLARE_API_TOKEN; run from a clone of this repo)
//   postizez setup [--name <client>] [--harness auto|claude|codex|cursor|none] [--allow-ip <ip>] [--subdomain <name>] [--json]
//   postizez update      pull the latest postizEZ, then re-run setup (keeps your token and data)
//   postizez install-mcp [--harness auto|claude|codex|cursor]
//
// Access (needs an admin client token)
//   postizez token create --name <n> --role viewer|scheduler|publisher|admin [--ttl 2h] [--accounts a,b] [--allow-ip ip] [--env]
//   postizez token list | postizez token revoke <name>
//   postizez connect <facebook|instagram|x|reddit>     one-time link for the account owner
//   postizez disconnect <account id>                   remove an account and its tokens
//   postizez connector-url [--name <n>] [--role publisher]  private MCP URL for the Claude / ChatGPT apps
//
// Posts
//   postizez status | accounts | list [queue|pending|done|failed|all] | get <id>
//   postizez schedule --account <id> --text "…" [--at <ISO>] [--media <url|file>]... [--settings '<json>'] [--key <idempotency key>]
//   postizez now --account <id> --text "…" [--media <url|file>]... [--key <idempotency key>]
//   postizez update <id> [--text …] [--at …] | cancel <id> | retry <id> [--at …] | delete <id> | upload <file>
//
// MCP
//   postizez mcp        stdio MCP server that forwards to the Worker (keeps the token out of harness configs)
//
// Config: POSTIZEZ_URL / POSTIZEZ_TOKEN, else ~/.config/postizez/config.json (mode 600).
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SELF = fileURLToPath(import.meta.url);
const CONF_DIR = join(homedir(), '.config', 'postizez');
const CONF = join(CONF_DIR, 'config.json');
const APP_KEYS = ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET', 'X_API_KEY', 'X_API_SECRET', 'REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET'];

// ── args ─────────────────────────────────────────────────────────────────
const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (!a.startsWith('--')) { pos.push(a); continue; }
  const k = a.slice(2);
  const boolean = ['json', 'env'].includes(k);
  const v = boolean ? true : rest[++i];
  if (k === 'media' || k === 'allow-ip') flags[k] = [...(flags[k] || []), v];
  else flags[k] = v;
}

// ── output ───────────────────────────────────────────────────────────────
const die = (m) => { console.error(`postizez: ${m}`); process.exit(1); };
const print = (o) => console.log(JSON.stringify(o, null, 2));
const log = (m) => { if (!flags.json) console.error(m); };

// ── config ───────────────────────────────────────────────────────────────
function readConf() {
  try { return JSON.parse(readFileSync(CONF, 'utf8')); } catch { return {}; }
}
function writeConf(c) {
  mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONF, JSON.stringify(c, null, 2), { mode: 0o600 });
}
const conf = () => ({ url: process.env.POSTIZEZ_URL || readConf().url, token: process.env.POSTIZEZ_TOKEN || readConf().token });

// ── API ──────────────────────────────────────────────────────────────────
async function api(op, body, raw) {
  const { url, token } = conf();
  if (!url || !token) die('not configured: run `postizez setup`, or set POSTIZEZ_URL and POSTIZEZ_TOKEN');
  const res = await fetch(`${url.replace(/\/$/, '')}/api/${op}${raw ? `?filename=${encodeURIComponent(raw.name)}` : ''}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': raw ? raw.type : 'application/json' },
    body: raw ? raw.bytes : JSON.stringify(body || {}),
  });
  const out = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) die(out.error || `HTTP ${res.status}`);
  return out;
}
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
const upload = (file) => api('uploadMedia', null, { name: basename(file), type: TYPES[file.split('.').pop().toLowerCase()] || 'application/octet-stream', bytes: readFileSync(file) });
const mediaArgs = async () => Promise.all((flags.media || []).map(async (m) => (/^https?:/.test(m) ? { url: m } : upload(m))));
const postArgs = async () => ({
  account: flags.account, text: flags.text, at: flags.at, media: await mediaArgs(),
  settings: flags.settings ? JSON.parse(flags.settings) : undefined, idempotencyKey: flags.key,
});

// ── setup helpers ────────────────────────────────────────────────────────
function run(command, args, opts = {}) {
  const r = spawnSync(command, args, { cwd: REPO, encoding: 'utf8', env: process.env, ...opts });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` };
}
const wrangler = (...args) => run(join(REPO, 'node_modules', '.bin', 'wrangler'), args);
const has = (bin) => run('sh', ['-c', `command -v ${bin}`]).ok;

async function cf(method, path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

const bucketName = () => readFileSync(join(REPO, 'wrangler.jsonc'), 'utf8').match(/"bucket_name"\s*:\s*"([^"]+)"/)[1];

async function waitForHealth(url) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 10_000)); // a new workers.dev subdomain needs a few minutes for TLS
  }
  return false;
}

/** Write the first admin client straight into R2 (Cloudflare credentials are the root of trust). */
function bootstrapClient(name, allowIps) {
  const id = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  const client = {
    id, name, role: 'admin', secretHash: createHash('sha256').update(secret).digest('hex'),
    ...(allowIps?.length ? { allowIps } : {}),
    createdAt: new Date().toISOString(), createdBy: 'postizez setup',
  };
  const file = join(tmpdir(), `postizez-client-${id}.json`);
  writeFileSync(file, JSON.stringify(client), { mode: 0o600 });
  const r = wrangler('r2', 'object', 'put', `${bucketName()}/clients/${id}.json`, '--remote', '--file', file, '--content-type', 'application/json');
  rmSync(file, { force: true });
  if (!r.ok) die(`could not write the client token to R2:\n${r.out}`);
  return `pez_${id}_${secret}`;
}

function installMcp(harness) {
  const want = harness || 'auto';
  const bridge = ['node', SELF, 'mcp'];
  const done = [];
  if ((want === 'auto' && has('claude')) || want === 'claude') {
    run('claude', ['mcp', 'remove', '--scope', 'user', 'postizez']);
    const r = run('claude', ['mcp', 'add', '--scope', 'user', 'postizez', '--', ...bridge]);
    done.push({ harness: 'claude-code', ok: r.ok, detail: r.ok ? 'user scope' : r.out.trim() });
  }
  if ((want === 'auto' && has('codex')) || want === 'codex') {
    run('codex', ['mcp', 'remove', 'postizez']);
    const r = run('codex', ['mcp', 'add', 'postizez', '--', ...bridge]);
    done.push({ harness: 'codex', ok: r.ok, detail: r.ok ? '' : r.out.trim() });
  }
  const cursorDir = join(homedir(), '.cursor');
  if ((want === 'auto' && existsSync(cursorDir)) || want === 'cursor') {
    const file = join(cursorDir, 'mcp.json');
    let cfg = {};
    try { cfg = JSON.parse(readFileSync(file, 'utf8')); } catch {}
    cfg.mcpServers = { ...(cfg.mcpServers || {}), postizez: { command: 'node', args: [SELF, 'mcp'] } };
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(file, JSON.stringify(cfg, null, 2));
    done.push({ harness: 'cursor', ok: true, detail: file });
  }
  return done;
}

const cfErrors = (r) => (r.errors || []).map((e) => `${e.message} [${e.code}]`).join('; ') || 'unknown error';

/** Turn wrangler's R2 errors into the step the owner has to take. */
function r2Problem(out, acct) {
  if (/10042|enable R2/i.test(out)) {
    die(`R2 storage isn't turned on for this Cloudflare account yet. The owner opens https://dash.cloudflare.com/${acct}/r2/overview and clicks "Purchase R2 Plan" (the free tier costs $0, but Cloudflare asks for a payment method). Then re-run setup.`);
  }
  if (/10000|Authentication error|not authorized|permission/i.test(out)) {
    die('the API token has no R2 access. Edit the token at https://dash.cloudflare.com/profile/api-tokens and add "Account → Workers R2 Storage → Edit", then re-run setup.');
  }
  die(`R2 failed:\n${out}`);
}

async function setup() {
  if (!process.env.CLOUDFLARE_API_TOKEN) die('set CLOUDFLARE_API_TOKEN (needs Workers Scripts:Edit, Workers R2 Storage:Edit, Account Settings:Read)');
  if (!existsSync(join(REPO, 'wrangler.jsonc'))) die('run setup from a clone of the postizEZ repo');
  const steps = [];
  const step = (name, detail = '') => { steps.push({ step: name, detail }); log(`✓ ${name}${detail ? ` — ${detail}` : ''}`); };

  if (!existsSync(join(REPO, 'node_modules', '.bin', 'wrangler'))) {
    log('… installing dependencies');
    const r = run('npm', ['install', '--no-audit', '--no-fund']);
    if (!r.ok) die(`npm install failed:\n${r.out}`);
    step('dependencies installed');
  }

  // Account
  const listed = await cf('GET', '/accounts?per_page=50');
  if (!listed.success) die(`Cloudflare rejected the API token (${cfErrors(listed)}). Make a new one with the "Edit Cloudflare Workers" template.`);
  if (!process.env.CLOUDFLARE_ACCOUNT_ID) {
    const accts = listed.result || [];
    if (!accts.length) die('the API token cannot reach any Cloudflare account. Make it with the "Edit Cloudflare Workers" template, with "All accounts" or your account selected.');
    if (accts.length !== 1) die(`the token can reach ${accts.length} accounts; set CLOUDFLARE_ACCOUNT_ID to one of: ${accts.map((a) => `${a.id} (${a.name})`).join(', ')}`);
    process.env.CLOUDFLARE_ACCOUNT_ID = accts[0].id;
  }
  const acct = process.env.CLOUDFLARE_ACCOUNT_ID;
  step('Cloudflare account', acct);

  // workers.dev subdomain (new accounts have none)
  const sub = await cf('GET', `/accounts/${acct}/workers/subdomain`);
  if (!sub.result?.subdomain) {
    const name = flags.subdomain || `postizez-${randomBytes(3).toString('hex')}`;
    const made = await cf('PUT', `/accounts/${acct}/workers/subdomain`, { subdomain: name });
    if (!made.success) die(`could not create a workers.dev subdomain (${cfErrors(made)}). Open https://dash.cloudflare.com/${acct}/workers-and-pages once to create it, or pass --subdomain <another-name>, then re-run setup.`);
    step('workers.dev subdomain created', name);
  }

  // Bucket
  const bucket = bucketName();
  const buckets = wrangler('r2', 'bucket', 'list');
  if (!buckets.ok) r2Problem(buckets.out, acct);
  if (!new RegExp(`^name:\\s+${bucket}\\s*$`, 'm').test(buckets.out)) {
    const r = wrangler('r2', 'bucket', 'create', bucket);
    if (!r.ok && !/already exists/i.test(r.out)) r2Problem(r.out, acct);
    step('R2 bucket created', bucket);
  } else step('R2 bucket', bucket);

  // Deploy
  const d = wrangler('deploy');
  if (!d.ok) die(`deploy failed:\n${d.out}`);
  const url = (d.out.match(/https:\/\/[\w.-]+\.workers\.dev/) || [])[0] || conf().url;
  if (!url) die(`deployed, but could not find the Worker URL in:\n${d.out}`);
  step('Worker deployed', url);

  // Platform app keys present in the environment become Worker secrets
  const secrets = Object.fromEntries(APP_KEYS.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  if (Object.keys(secrets).length) {
    const file = join(tmpdir(), `postizez-secrets-${randomBytes(4).toString('hex')}.json`);
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
    const r = wrangler('secret', 'bulk', file);
    rmSync(file, { force: true });
    if (!r.ok) die(`setting secrets failed:\n${r.out}`);
    step('platform app keys set', Object.keys(secrets).join(', '));
  }

  log('… waiting for the Worker to answer (a new workers.dev subdomain can take a few minutes)');
  if (!(await waitForHealth(url))) die(`${url}/health did not answer; retry \`postizez setup\` in a few minutes`);
  step('Worker healthy');

  // This machine's admin client (reused if the saved token still works)
  const saved = readConf();
  let token = saved.url === url ? saved.token : undefined;
  if (token) {
    const r = await fetch(`${url}/api/status`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) token = undefined;
  }
  if (!token) {
    const name = flags.name || `${hostname().replace(/[^\w.-]/g, '-')}-admin`;
    token = bootstrapClient(name, flags['allow-ip']);
    step('admin client issued for this machine', name);
  } else step('admin client', 'reusing saved token');
  writeConf({ url, token });
  step('config saved', CONF);

  const harness = flags.harness || 'auto';
  const installed = harness === 'none' ? [] : installMcp(harness);
  for (const h of installed) step(`MCP registered in ${h.harness}`, h.ok ? h.detail : `FAILED: ${h.detail}`);

  // What's left, plus ready-made connect links for configured platforms
  const status = await api('status');
  const links = [];
  for (const p of status.platforms) {
    if (p.appConfigured && !p.accounts) links.push({ platform: p.platform, ...(await api('connectLink', { platform: p.platform })) });
  }
  const result = { url, config: CONF, mcp: installed, steps, nextSteps: status.nextSteps, connectLinks: links };
  if (flags.json) return print(result);
  if (links.length) {
    log('\nAsk the account owner to open these in their browser (one-time, 30 minutes):');
    for (const l of links) log(`  ${l.platform}: ${l.url}`);
  }
  const missing = status.platforms.filter((p) => !p.appConfigured);
  if (missing.length) {
    log(`\nPlatforms without app keys: ${missing.map((p) => p.platform).join(', ')}.`);
    log('Create the apps with docs/browser-playbook.md (on the owner\'s computer), then re-run setup with the keys in the environment.');
  }
  log(`\nDone. Try: postizez status`);
}

// ── stdio MCP bridge ─────────────────────────────────────────────────────
async function mcpBridge() {
  const { url, token } = conf();
  if (!url || !token) die('not configured: run `postizez setup`, or set POSTIZEZ_URL and POSTIZEZ_TOKEN');
  const rl = createInterface({ input: process.stdin });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      try {
        const res = await fetch(`${url.replace(/\/$/, '')}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
          body: line,
        });
        if (res.status === 202) return;
        const text = await res.text();
        if (!res.ok && msg.id !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `postizEZ HTTP ${res.status}: ${text.slice(0, 300)}` } }) + '\n');
        } else if (text) process.stdout.write(text.replace(/\n/g, '') + '\n');
      } catch (err) {
        if (msg.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(err) } }) + '\n');
      }
    });
  });
  rl.on('close', () => chain.then(() => process.exit(0)));
}

// ── commands ─────────────────────────────────────────────────────────────
switch (cmd) {
  case 'setup': await setup(); break;
  case 'install-mcp': print(installMcp(flags.harness)); break;
  case 'mcp': await mcpBridge(); break;

  case 'token': {
    const sub = pos[0];
    if (sub === 'create') {
      const out = await api('createClient', {
        name: flags.name, role: flags.role || 'scheduler', ttl: flags.ttl,
        accounts: flags.accounts ? flags.accounts.split(',') : undefined, allowIps: flags['allow-ip'],
      });
      if (flags.env) console.log(`POSTIZEZ_URL=${conf().url}\nPOSTIZEZ_TOKEN=${out.token}`);
      else print(out);
    } else if (sub === 'list') print(await api('listClients'));
    else if (sub === 'revoke') print(await api('revokeClient', { name: pos[1] }));
    else die('usage: postizez token create|list|revoke');
    break;
  }
  case 'connect': print(await api('connectLink', { platform: pos[0] })); break;
  case 'disconnect': print(await api('disconnectAccount', { account: pos[0] })); break;
  case 'update': {
    // Pull the latest code, then redeploy. Data, tokens and secrets stay in Cloudflare.
    const pull = run('git', ['pull', '--ff-only']);
    if (!pull.ok) die(`git pull failed (local changes?):\n${pull.out}`);
    log(pull.out.trim());
    const inst = run('npm', ['install', '--no-audit', '--no-fund']);
    if (!inst.ok) die(`npm install failed:\n${inst.out}`);
    await setup();
    break;
  }
  case 'connector-url': {
    // For apps that take only a URL (Claude, ChatGPT custom connectors): the token rides in the path.
    const out = await api('createClient', { name: flags.name || `chat-app-${randomBytes(2).toString('hex')}`, role: flags.role || 'publisher', ttl: flags.ttl, accounts: flags.accounts ? flags.accounts.split(',') : undefined });
    const url = `${conf().url.replace(/\/$/, '')}/mcp/${out.token}`;
    if (flags.json) print({ url, client: out.client });
    else console.log(url);
    break;
  }

  case 'status': print(await api('status')); break;
  case 'accounts': print(await api('accounts')); break;
  case 'list': {
    const { posts } = await api('list', { status: pos[0] || 'queue', limit: Number(flags.limit) || 50 });
    if (flags.json) print(posts);
    else for (const p of posts) console.log([p.status.padEnd(7), p.at.slice(0, 16), p.id, p.account, JSON.stringify(p.text.slice(0, 60)), p.result?.url || p.error?.slice(0, 80) || ''].join('  '));
    break;
  }
  case 'get': print(await api('get', { id: pos[0] })); break;
  case 'schedule': print(await api('schedule', await postArgs())); break;
  case 'now': print(await api('postNow', await postArgs())); break;
  case 'update': print(await api('update', { id: pos[0], text: flags.text, at: flags.at, ...(flags.media ? { media: await mediaArgs() } : {}) })); break;
  case 'cancel': print(await api('cancel', { id: pos[0] })); break;
  case 'retry': print(await api('retry', { id: pos[0], at: flags.at })); break;
  case 'delete': print(await api('deletePublished', { id: pos[0] })); break;
  case 'upload': print(await upload(pos[0])); break;

  default:
    {
      const lines = readFileSync(SELF, 'utf8').split('\n');
      const header = lines.slice(1, lines.findIndex((l, i) => i > 0 && !l.startsWith('//')));
      console.log(header.map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    }
}
