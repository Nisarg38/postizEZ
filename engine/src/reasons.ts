// The engine never returns a platform's own words. Every `error` and `warning`
// it returns is fixed text built from the platform, the outcome and the HTTP
// status, and a reason code (below) says why, chosen only from structured
// signals: the exception class a provider throws, a provider's numeric or
// enumerated error code, and the HTTP status. Never from free text.
import { BadBody, Disconnect, RefreshToken } from '../../src/platforms';
import type { Reason } from './types';

/** The last refusal a call saw: HTTP status and the provider's own error code, if it gave one. */
/** `at` (host and path of the refused request, no query) and `words` (see wordsOf) are for the log line only. */
export type Signal = { status?: number; code?: string | number; subcode?: number; at?: string; words?: string };

/**
 * The plain words of a refusal, for the log line only: lowercase or capitalised words of 2 to 14 letters,
 * 80 characters at most. Anything with a digit, a symbol or mixed case (tokens, secrets, ids, addresses)
 * is dropped, so what a platform echoes back never reaches the log.
 */
export const wordsOf = (text: string): string =>
  (text.slice(0, 600).match(/[A-Za-z0-9_-]+/g) || []).filter((w) => /^[A-Z]?[a-z]{1,13}$/.test(w)).join('_').slice(0, 80);

// Graph API error codes (developers.facebook.com/docs/graph-api/guides/error-handling).
const GRAPH: Record<number, Reason> = {
  190: 'auth', 102: 'auth', 463: 'auth', 467: 'auth',
  10: 'permission', 200: 'permission', 210: 'permission', 230: 'permission',
  4: 'rate_limited', 17: 'rate_limited', 32: 'rate_limited', 613: 'rate_limited',
  368: 'policy',
  506: 'duplicate',
  324: 'media_rejected', 352: 'media_rejected',
  1: 'server_error', 2: 'server_error',
};

// AT Protocol XRPC error names (Bluesky).
const XRPC: Record<string, Reason> = {
  RateLimitExceeded: 'rate_limited',
  AuthRequired: 'auth', AuthenticationRequired: 'auth', ExpiredToken: 'auth', InvalidToken: 'auth', AccountDeactivated: 'auth',
  AccountTakedown: 'policy',
  BlobTooLarge: 'media_too_large',
  RecordNotFound: 'not_found',
};

const byStatus = (status?: number): Reason | undefined => {
  if (!status) return undefined;
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 404 || status === 410) return 'not_found';
  if (status === 409) return 'duplicate';
  if (status === 413) return 'media_too_large';
  if (status === 415) return 'media_rejected';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server_error';
  return undefined;
};

/** Why something failed, from structured signals only; `unknown` when there are none. */
export function reasonOf(signal: Signal | undefined, err?: unknown): Reason {
  if (err instanceof RefreshToken || err instanceof Disconnect) return 'auth';
  const code = signal?.code;
  if (typeof code === 'number' && GRAPH[code]) return GRAPH[code];
  if (typeof code === 'string' && Object.hasOwn(XRPC, code)) return XRPC[code];
  const s = byStatus(signal?.status);
  if (s) return s;
  if (err instanceof BadBody) return 'unknown';
  return 'unknown';
}

/** " (HTTP 400)" when the status is known. */
export const httpOf = (signal?: Signal) => (signal?.status ? ` (HTTP ${signal.status})` : '');

/** Fixed texts. Nothing a platform said goes into them. */
export const say = {
  refused: (p: string, s?: Signal) => `${p} refused the post${httpOf(s)}`,
  token: (p: string, s?: Signal) => `${p} rejected the channel's token${httpOf(s)}; refresh it, then publish again`,
  disconnected: (p: string, s?: Signal) => `${p} no longer accepts this channel${httpOf(s)}; reconnect it`,
  unclear: (p: string, s?: Signal) => `${p} may have published the post${httpOf(s)}; check it before posting again`,
  partlyLive: (p: string, s?: Signal) => `part of this post is already live on ${p}${httpOf(s)}; check it before posting again`,
  heldBack: (p: string, s?: Signal) => `${p} did not clearly answer a publishing request${httpOf(s)}; check the post before posting again`,
  unexpectedId: (p: string) => `${p} answered with a post id the engine cannot return; check the post by hand`,
  unreadable: (p: string) => `${p} handed out a credential the engine could not inspect; check the post by hand`,
  failed: (p: string, what: string, s?: Signal) => `${p} ${what} failed${httpOf(s)}`,
};
