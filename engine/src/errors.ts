// Errors the engine throws, the redaction applied to every message it returns,
// and the one log line it writes per call.
import type { EngineErrorCode } from './types';

export class EngineError extends Error {
  constructor(public readonly code: EngineErrorCode, message: string) {
    super(`[${code}] ${redact(message)}`);
    this.name = 'EngineError';
  }
}

/** Strips anything token-shaped from text that goes back to the caller. */
export function redact(text: string): string {
  return String(text)
    .replace(/(access_token|refresh_token|client_secret|oauth_token_secret|oauth_verifier|password|appPassword|code)=[^&\s"']+/gi, '$1=…')
    .replace(/(Bearer|OAuth)\s+[\w.~+/=-]{8,}/g, '$1 …')
    .replace(/"(access_?token|refresh_?token|accessJwt|refreshJwt|password|client_secret)"\s*:\s*"[^"]*"/gi, '"$1":"…"')
    .slice(0, 2000);
}

/**
 * A per-call app's secret is never handed back: should a platform or a
 * provider echo it, it is cut out of whatever the call returns or throws.
 * Sealed blobs and the channel's tokens are left as they are (ciphertext and
 * tokens are not text a secret could be echoed into).
 */
const OPAQUE = new Set(['context', 'pending', 'tokens']);
export function scrubber(secret: unknown): <V>(v: V) => V {
  if (typeof secret !== 'string' || !secret) return (v) => v;
  const deep = (v: any): any => {
    if (typeof v === 'string') return v.split(secret).join('…');
    if (Array.isArray(v)) return v.map(deep);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, OPAQUE.has(k) ? x : deep(x)]));
    return v;
  };
  return deep;
}

// Vendored Postiz code logs freely (whole error objects, request bodies).
// The engine must never log tokens, post text or account ids, so console is
// silenced for the whole isolate; `log` below is the only way out.
const out = console.log.bind(console);
for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) (console as any)[m] = () => {};

/** One line per call: method, platform, outcome. Nothing else, ever. */
export function log(method: string, platform: string, outcome: string) {
  const safe = (s: string) => String(s).replace(/[^\w:-]/g, '').slice(0, 40);
  out(`engine ${safe(method)} ${safe(platform)} ${safe(outcome)}`);
}
