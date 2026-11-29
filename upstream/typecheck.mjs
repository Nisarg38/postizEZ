#!/usr/bin/env node
// Type-check our code strictly. Postiz's vendored files are not strict-clean
// and must stay byte-for-byte, so their diagnostics are ignored.
import { spawnSync } from 'node:child_process';
const r = spawnSync('npx', ['tsc', '-p', '.', '--pretty', 'false'], { encoding: 'utf8' });
const ours = (r.stdout + r.stderr).split('\n').filter((l) => l.trim() && !l.startsWith(' ') && !l.startsWith('upstream/vendor/'));
if (ours.length) {
  console.error(ours.join('\n'));
  process.exit(1);
}
console.log('typecheck ok');
