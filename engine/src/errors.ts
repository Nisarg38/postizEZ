// Errors the engine throws, the redaction applied to every message it returns,
// and the one log line it writes per call.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { EngineErrorCode } from './types';

/** The current call's channel credentials (tokens, app password), cut out of every message the call builds. */
const quiet = new AsyncLocalStorage<string[]>();
const keepable = (values: unknown[]) => values.filter((v): v is string => typeof v === 'string' && v.length >= 12);
/** One list per call: a nested scope adds to it, so values learned anywhere in the call are cut everywhere in it. */
export const withQuiet = <T>(values: unknown[], fn: () => Promise<T>): Promise<T> => {
  const store = quiet.getStore();
  if (store) {
    store.push(...keepable(values));
    return fn();
  }
  return quiet.run(keepable(values), fn);
};
/** Credentials issued during the call (a fresh session or access token): cut out of everything the call returns. */
export const remember = (values: unknown[]) => {
  quiet.getStore()?.push(...keepable(values));
};
const quieted = () => quiet.getStore() || [];

export class EngineError extends Error {
  constructor(public readonly code: EngineErrorCode, message: string) {
    super(`[${code}] ${redact(message)}`);
    this.name = 'EngineError';
  }
}

/** Strips anything token-shaped from text that goes back to the caller. */
export function redact(text: string): string {
  // The call's app secrets first, before anything is cut short.
  return [...secrets(), ...quieted()].reduce((t, sec) => cut(t, sec), String(text))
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
export function clean<R>(r: R, secret: string, also: unknown[] = []): R {
  if (!r || typeof r !== 'object') return r;
  const o: any = r;
  // Tokens are checked against the call's app secret and the engine's own (whether or not the call passed an app).
  const tokens = o.step?.tokens ?? (typeof o.accessToken === 'string' ? o : o.tokens);
  if (tokens && [secret, ...also, ...secrets()].some((s) => typeof s === 'string' && s.length > 0 && carries(tokens, s))) throw new EngineError('platform', 'the platform returned an unexpected token');
  const out = { ...o };
  const all = [secret, ...also, ...secrets(), ...quieted()].filter((x): x is string => typeof x === 'string' && x.length > 0);
  const scrub = (t: string) => all.reduce((x, sec) => cut(x, sec), t);
  for (const k of ['error', 'warning']) if (typeof out[k] === 'string') out[k] = scrub(out[k]);
  // Addresses and profile fields the platform sent back: an optional one carrying a known credential is
  // left out; a required one (a login address, a name or id) makes the call fail.
  // The tokens this result hands over count too: they belong in `tokens`, nowhere else.
  const handed = tokens ? [tokens.accessToken, tokens.refreshToken, tokens.extra?.appPassword].filter((t): t is string => typeof t === 'string').flatMap((t) => [t, ...t.split(/:|___/)]).filter((t) => t.length >= 12) : [];
  // Checked as sent and percent-decoded (a credential can be encoded any way in a URL).
  const decoded = (v: string) => {
    const out = [v];
    for (const x of [v, v.replace(/\+/g, ' ')]) {
      try {
        out.push(decodeURIComponent(x));
      } catch {
        // not valid percent-encoding: as sent only
      }
    }
    return out;
  };
  const has = (v: unknown) => typeof v === 'string' && decoded(v).some((x) => [...all, ...handed].some((c) => carries(x, c)));
  // A published post whose id carries a credential: it may be live, but its id cannot be returned.
  if (out.status === 'published' && has(out.externalId)) return { status: 'unclear', error: 'the platform answered with an unexpected post id; check the post by hand' } as any;
  const refuse = () => new EngineError('platform', 'the platform returned an unexpected value');
  if (out.url !== undefined && (typeof out.url !== 'string' || has(out.url))) delete out.url;
  if (out.step && typeof out.step === 'object') {
    const step = { ...out.step };
    if (typeof step.error === 'string') step.error = scrub(step.error);
    if (has(step.url)) throw refuse();
    if (step.account && typeof step.account === 'object') {
      const acc = { ...step.account };
      for (const k of ['picture', 'username', 'instance']) if (has(acc[k])) delete acc[k];
      if (has(acc.name) || has(acc.externalId)) throw refuse();
      step.account = acc;
    }
    if (Array.isArray(step.options)) {
      step.options = step.options.map((opt: any) => {
        if (has(opt?.id) || has(opt?.label)) throw refuse();
        if (!has(opt?.picture)) return opt;
        const { picture: _, ...rest } = opt;
        return rest;
      });
    }
    out.step = step;
  }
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
