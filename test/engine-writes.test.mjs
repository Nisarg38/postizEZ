// Which writes the engine counts as "publishing" (engine/src/platforms.ts,
// harmlessWrite). Its own process: the module is bundled on its own here.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { loadEngine } from './engine/harness.mjs';

let harmlessWrite;
before(async () => {
  ({ mod: { harmlessWrite } } = await loadEngine('platforms.ts'));
});
const w = (url, body = '') => harmlessWrite('POST', new URL(url), body);

test('Threads: containers are harmless, threads_publish and auto-published text are not', () => {
  assert.equal(w('https://graph.threads.net/v1.0/1789/threads?media_type=IMAGE&image_url=x'), true);
  assert.equal(w('https://graph.threads.net/v1.0/me/threads', 'media_type=TEXT&text=hi'), true);
  const multipart = '------b\r\nContent-Disposition: form-data; name="media_type"\r\n\r\nTEXT\r\n------b--';
  assert.equal(w('https://graph.threads.net/v1.0/1789/threads', multipart), true);
  assert.equal(w('https://graph.threads.net/v1.0/1789/threads_publish?creation_id=c1'), false);
  assert.equal(w('https://graph.threads.net/v1.0/1789/threads?media_type=TEXT&auto_publish_text=true'), false);
  assert.equal(w('https://graph.threads.net/v1.0/1789/threads', 'media_type=TEXT&auto_publish_text=true'), false);
  assert.equal(w('https://graph.threads.net/v1.0/1789/threads', multipart.replace('"media_type"', '"auto_publish_text"')), false);
  assert.equal(w('https://graph.threads.net/v1.0/1789/threads/extra'), false);
  assert.equal(w('https://graph.threads.net.evil.example/v1.0/1789/threads'), false);
});
