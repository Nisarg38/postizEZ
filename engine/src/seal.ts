// Sealed blobs: the engine's state between calls (connect steps, a pending
// publish), handed to the caller to keep. AES-256-GCM with a key derived from
// the ENGINE_SECRET by HKDF, one key per purpose. The purpose and a binding
// (platform, channel) are authenticated as additional data, and the expiry is
// inside the ciphertext, so the caller can neither read, forge, alter, extend
// nor move a blob to another purpose or channel.
import { EngineError } from './errors';

const VERSION = 'e1';
const enc = new TextEncoder();
const dec = new TextDecoder();
const keys = new Map<string, Promise<CryptoKey>>();

export const MIN_SECRET_LENGTH = 32;
const MAX_BLOB = 64_000;

function key(secret: string, purpose: string) {
  const id = `${purpose}\u0000${secret}`;
  let k = keys.get(id);
  if (!k) {
    k = crypto.subtle
      .importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey'])
      .then((base) =>
        crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('postizez-engine-seal-v1'), info: enc.encode(purpose) },
          base,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        )
      );
    keys.set(id, k);
  }
  return k;
}

const b64u = (b: Uint8Array) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export const requireSecret = (env: { ENGINE_SECRET?: string }) => checkSecret(env.ENGINE_SECRET);

function checkSecret(secret: string | undefined): asserts secret is string {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new EngineError('not_configured', `ENGINE_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters (openssl rand -hex 32)`);
  }
}

export async function seal(secret: string | undefined, purpose: string, binding: string, data: unknown, ttlMs: number): Promise<string> {
  checkSecret(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = enc.encode(JSON.stringify({ exp: Date.now() + ttlMs, data }));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(`${VERSION}|${purpose}|${binding}`) }, await key(secret, purpose), plain)
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  const blob = `${VERSION}.${b64u(out)}`;
  if (blob.length > MAX_BLOB) throw new EngineError('platform', 'too much state to hand back (e.g. too many pages to choose from)');
  return blob;
}

/** Opens a blob sealed for this purpose and binding. Throws EngineError "expired" for anything else. */
export async function unseal<T>(secret: string | undefined, purpose: string, binding: string, blob: unknown): Promise<T> {
  checkSecret(secret);
  const bad = () => new EngineError('expired', 'This step expired or is not valid. Start again.');
  if (typeof blob !== 'string' || !blob.startsWith(`${VERSION}.`) || blob.length > MAX_BLOB) throw bad();
  let plain: ArrayBuffer;
  try {
    const raw = unb64u(blob.slice(VERSION.length + 1));
    if (raw.length < 12 + 16) throw bad();
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: enc.encode(`${VERSION}|${purpose}|${binding}`) },
      await key(secret, purpose),
      raw.slice(12)
    );
  } catch {
    throw bad();
  }
  const { exp, data } = JSON.parse(dec.decode(plain));
  if (typeof exp !== 'number' || Date.now() > exp) throw bad();
  return data as T;
}
