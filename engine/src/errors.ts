// Errors the engine throws, the redaction applied to every message it returns,
// and the one log line it writes per call.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { EngineErrorCode } from './types';

/** The current call's channel credentials (tokens, app password), cut out of every message the call builds. */
const quiet = new AsyncLocalStorage<string[]>();
const keepable = (values: unknown[]) => values.filter((v): v is string => typeof v === 'string' && v.length >= 12 && v.length <= 8192);
/** At most this many credentials per call (a call meets a handful); duplicates are kept once. */
const MAX_QUIET = 64;
const add = (store: string[], values: unknown[]) => {
  for (const v of keepable(values)) if (store.length < MAX_QUIET && !store.includes(v)) store.push(v);
};
/** One list per call: a nested scope adds to it, so values learned anywhere in the call are cut everywhere in it. */
export const withQuiet = <T>(values: unknown[], fn: () => Promise<T>): Promise<T> => {
  const store = quiet.getStore();
  if (store) {
    add(store, values);
    return fn();
  }
  const fresh: string[] = [];
  add(fresh, values);
  return quiet.run(fresh, fn);
};
/** Credentials issued during the call (a fresh session or access token): cut out of everything the call returns. */
export const remember = (values: unknown[]) => {
  const store = quiet.getStore();
  if (store) add(store, values);
};
const quieted = () => quiet.getStore() || [];
/** Calls in which a credential was issued that could not be read (too large an answer): their diagnostics are withheld. */
const tainted = new WeakSet<string[]>();
export const taint = () => {
  const store = quiet.getStore();
  if (store) tainted.add(store);
};
const isTainted = () => {
  const store = quiet.getStore();
  return !!store && tainted.has(store);
};

export class EngineError extends Error {
  constructor(public readonly code: EngineErrorCode, message: string) {
    super(`[${code}] ${redact(message)}`);
    this.name = 'EngineError';
  }
}

/** Strips anything token-shaped from text that goes back to the caller. */
export function redact(text: string): string {
  if (isTainted()) return WITHHELD;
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

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const chr = (n: number, m: string) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m);

/** One round of undoing escapes: \u, \x and \/ escapes, HTML character references, and %-runs read as UTF-8. */
function unescapeOnce(v: string): string {
  const x = v
    .replace(/\\\\/g, '\\') // an escaped backslash (text that was JSON-encoded once more)
    .replace(/\\u\{([0-9a-f]{1,6})\}/gi, (m, h) => chr(parseInt(h, 16), m))
    .replace(/\\u([0-9a-f]{4})/gi, (m, h) => chr(parseInt(h, 16), m))
    .replace(/\\x([0-9a-f]{2})/gi, (m, h) => chr(parseInt(h, 16), m))
    .replace(/\\\//g, '/')
    .replace(/&#x([0-9a-f]{1,6});?/gi, (m, h) => chr(parseInt(h, 16), m))
    .replace(/&#(\d{1,7});?/g, (m, d) => chr(parseInt(d, 10), m))
    .replace(/&(amp|lt|gt|quot|apos);/gi, (_, n) => ENTITY[n.toLowerCase()]);
  return x.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }
  });
}

/**
 * The ways a value can appear in text: as written, and with escapes undone round after round until
 * nothing changes (percent-encoding as UTF-8, double encoding, \uXXXX, HTML references, in any mix),
 * also reading '+' as a space, and in Unicode compatibility form (NFKC).
 */
function readings(v: string): string[] {
  const out = new Set<string>();
  for (const start of [v, v.replace(/\+/g, ' ')]) {
    let cur = start;
    out.add(cur);
    for (let i = 0; i < 8; i++) {
      const next = unescapeOnce(cur);
      if (next === cur) break;
      out.add(next);
      cur = next;
    }
  }
  for (const x of [...out]) out.add(x.normalize('NFKC'));
  return [...out];
}

/** Does this text hold the credential, in any of those readings? */
export function contains(text: string, secret: string): boolean {
  return !!secret && readings(String(text)).some((x) => x.includes(secret));
}

/** What a diagnostic becomes when a credential in it cannot be cut out exactly. */
const WITHHELD = 'details withheld (they held a credential)';

/**
 * Cuts a secret out of text, as written and URL- or form-encoded, and the
 * start of one left at the end of text that was cut short elsewhere. If the
 * secret can still be read in it some other way, the whole text is withheld.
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
  return contains(out, secret) ? WITHHELD : out;
}

/** Does any string in this value (tokens, at any depth) contain the secret, as written or encoded? */
const carries = (v: unknown, secret: string): boolean =>
  typeof v === 'string' ? formsOf(secret).some((f) => v.includes(f)) || contains(v, secret) : !!v && typeof v === 'object' && Object.values(v).some((x) => carries(x, secret));

/** Cuts the secret out of a result's diagnostics (ids, URLs and sealed blobs untouched); refuses tokens that carry it. */
export function clean<R>(r: R, secret: string, also: unknown[] = []): R {
  if (!r || typeof r !== 'object') return r;
  const o: any = r;
  // Tokens are checked against the call's app secret and the engine's own (whether or not the call passed an app).
  const tokens = o.step?.tokens ?? (typeof o.accessToken === 'string' ? o : o.tokens);
  if (tokens && [secret, ...also, ...secrets()].some((s) => typeof s === 'string' && s.length > 0 && carries(tokens, s))) throw new EngineError('platform', 'the platform returned an unexpected token');
  const out = { ...o };
  const all = [secret, ...also, ...secrets(), ...quieted()].filter((x): x is string => typeof x === 'string' && x.length > 0);
  const scrub = (t: string) => (isTainted() ? WITHHELD : all.reduce((x, sec) => cut(x, sec), t));
  for (const k of ['error', 'warning']) if (typeof out[k] === 'string') out[k] = scrub(out[k]);
  // Addresses and profile fields the platform sent back: an optional one carrying a known credential is
  // left out; a required one (a login address, a name or id) makes the call fail.
  // The tokens this result hands over count too: they belong in `tokens`, nowhere else.
  const handed = tokens ? [tokens.accessToken, tokens.refreshToken, tokens.extra?.appPassword].filter((t): t is string => typeof t === 'string').flatMap((t) => [t, ...t.split(/:|___/)]).filter((t) => t.length >= 12) : [];
  // Checked in every reading (a credential can be encoded any way in a URL).
  const has = (v: unknown) => typeof v === 'string' && [...all, ...handed].some((c) => carries(v, c));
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
