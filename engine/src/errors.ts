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
  // The call's app secrets first, before anything is cut short.
  return secrets().reduce((t, sec) => cut(t, sec), String(text))
    .replace(/(access_token|refresh_token|client_secret|oauth_token_secret|oauth_verifier|password|appPassword|code)=[^&\s"']+/gi, '$1=…')
    .replace(/(Bearer|OAuth)\s+[\w.~+/=-]{8,}/g, '$1 …')
    .replace(/"(access_?token|refresh_?token|accessJwt|refreshJwt|password|client_secret)"\s*:\s*"[^"]*"/gi, '"$1":"…"')
    .slice(0, 2000);
}

/** The current call's app secrets (registered by appkeys.ts). */
let secrets: () => string[] = () => [];
export const useSecrets = (fn: () => string[]) => {
  secrets = fn;
};

/** A secret as written, URL-encoded and form-encoded. */
function formsOf(secret: string): string[] {
  const forms = new Set([secret]);
  try {
    forms.add(encodeURIComponent(secret));
    forms.add(new URLSearchParams({ s: secret }).toString().slice(2));
  } catch {
    // not encodable (a lone surrogate): only the plain form can appear
  }
  return [...forms];
}

/**
 * Cuts a secret out of text, as written and URL- or form-encoded, and the
 * start of one left at the end of text that was cut short elsewhere.
 */
export function cut(text: string, secret: unknown): string {
  if (typeof secret !== 'string' || !secret) return text;
  let out = String(text);
  for (const form of formsOf(secret)) {
    out = out.split(form).join('…');
    for (let k = Math.min(form.length - 1, out.length); k >= 3; k--) {
      if (out.endsWith(form.slice(0, k))) {
        out = out.slice(0, -k) + '…';
        break;
      }
    }
  }
  return out;
}

/** Does any string in this value (tokens, at any depth) contain the secret, as written or encoded? */
const carries = (v: unknown, secret: string): boolean =>
  typeof v === 'string' ? formsOf(secret).some((f) => v.includes(f)) : !!v && typeof v === 'object' && Object.values(v).some((x) => carries(x, secret));

/** Cuts the secret out of a result's diagnostics (ids, URLs and sealed blobs untouched); refuses tokens that carry it. */
export function clean<R>(r: R, secret: string): R {
  if (!r || typeof r !== 'object') return r;
  const o: any = r;
  // Tokens are checked against the call's app secret and the engine's own (whether or not the call passed an app).
  const tokens = o.step?.tokens ?? (typeof o.accessToken === 'string' ? o : o.tokens);
  if (tokens && [secret, ...secrets()].some((s) => !!s && carries(tokens, s))) throw new EngineError('platform', 'the platform returned an unexpected token');
  if (!secret) return r;
  const out = { ...o };
  for (const k of ['error', 'warning']) if (typeof out[k] === 'string') out[k] = cut(out[k], secret);
  if (out.step && typeof out.step.error === 'string') out.step = { ...out.step, error: cut(out.step.error, secret) };
  return out;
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
