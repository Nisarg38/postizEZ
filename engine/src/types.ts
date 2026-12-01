// The engine's public API: what a Worker that binds to it can call.
//
// Additions to the first version of this interface are marked "(added)"; see
// docs/engine.md#api-changes for why each one exists.

export type Platform = 'bluesky' | 'mastodon' | 'x' | 'linkedin' | 'facebook' | 'instagram' | 'threads';

/** Decrypted channel credentials, passed in per call and never kept by the engine. */
export type ChannelTokens = {
  accessToken: string;
  refreshToken?: string;
  /** ms since epoch */
  expiresAt?: number;
  /**
   * Platform extras the engine needs:
   *   mastodon  instance: "https://mastodon.social"
   *   bluesky   service, identifier, appPassword (Postiz signs in with the app password on every post)
   */
  extra?: Record<string, string>;
};

export type ChannelRef = { platform: Platform; externalId: string; tokens: ChannelTokens };

/**
 * (added) A developer app's keys for one call, instead of the engine's own
 * secrets: for X the API key and secret, for LinkedIn the client id and
 * secret, for Facebook and Instagram the Meta app id and secret, for Threads
 * the Threads app id and secret (Meta shows them separately). Optional on
 * every method that uses app keys; without it the engine's secrets are used.
 * Bluesky and Mastodon use no app keys and refuse it. The secret is never
 * logged or returned; in a connect it travels only inside the sealed context.
 * A channel connected with an app must be used with that same app. Leave the
 * field out for the engine's keys; null or a malformed value is refused. Keys
 * must have the platform's shape (docs/engine.md#per-call-app-credentials).
 */
export type AppCredentials = { clientId: string; clientSecret: string };

/** `thumbnail` (added): cover image for a video (Facebook Reels, Instagram Reels). */
export type EngineMedia = { url: string; type: 'image' | 'video'; alt?: string; thumbnail?: string };
export type EnginePost = { text: string; media?: EngineMedia[]; settings?: Record<string, unknown> };

export type ValidateResult = { ok: true } | { ok: false; errors: string[] };

/**
 * Why a publish failed, when it is known (added):
 *   refresh_token  the platform rejected the token before anything was posted: refresh, then publish again
 *   disconnected   the platform will keep refusing this channel: the owner must reconnect it
 *   bad_body       the platform refused the post itself (content, media, settings)
 *   invalid        the request or the engine's configuration is wrong; nothing was sent
 */
export type FailureCode = 'refresh_token' | 'disconnected' | 'bad_body' | 'invalid';

/**
 * (added) Why something went wrong, in a fixed vocabulary the engine assigns
 * itself, from structured signals only (the exception class a provider
 * throws, a provider's numeric or enumerated error code, the HTTP status),
 * never from a platform's text. `unknown` when there is no such signal.
 *   too_long, media_rejected, media_too_large  the post or its media
 *   duplicate                                   the platform has this post already
 *   rate_limited                                too many requests
 *   auth, permission                            the token, or what it may do
 *   not_found                                   the thing asked for is not there
 *   policy                                      the platform's rules refused it
 *   server_error, network                       the platform or the connection failed
 *   unknown                                     no structured signal
 */
export type Reason =
  | 'too_long' | 'media_rejected' | 'media_too_large' | 'duplicate' | 'rate_limited'
  | 'auth' | 'permission' | 'not_found' | 'policy' | 'server_error' | 'network' | 'unknown';

/**
 * Publish outcome. Only `retry` may be tried again (rate limits, brief network
 * failures). `unclear` means the post may or may not be live: the app marks it
 * for a check and never re-posts it.
 *
 * (added) `pending`: the platform accepted the upload but is still processing
 * it (videos, mostly). Call continuePublish with `pending` after
 * `retryAfterMs`. Continuing may create the post, so a continuePublish whose
 * answer was lost is `unclear`, like a lost publish.
 * (added) `warning` on `published`: live, but a follow-up step failed (e.g. a cover image).
 * (added) `code` on `failed`.
 * (changed) `error` and `warning` are fixed text from the platform name, the outcome and the HTTP
 * status, never the platform's own words. (added) `reason` on `failed`, `unclear` and a `published`
 * with a `warning`: see Reason. (`retry` keeps its own `reason`.)
 */
export type PublishResult =
  | { status: 'published'; externalId: string; url?: string; tokens?: ChannelTokens; warning?: string; reason?: Reason }
  | { status: 'pending'; pending: string; retryAfterMs: number }
  | { status: 'retry'; reason: 'rate_limit' | 'network'; retryAfterMs?: number }
  | { status: 'failed'; error: string; code?: FailureCode; reason?: Reason }
  | { status: 'unclear'; error: string; reason?: Reason };

/**
 * `live`: the platform returned the post by its id (and, for Facebook, it is published).
 * `missing`: only X by id, from its documented not-found answer: the post may be resent (have a person confirm first).
 * `unknown`: anything else, including every lookup without an id.
 * (changed) `live` no longer has `externalId`: it was for a post found by its text, which the
 * engine no longer does.
 */
export type StatusResult =
  | { status: 'live'; url?: string }
  | { status: 'missing' }
  | { status: 'unknown'; error: string };

/**
 * externalId is unique across the whole platform. For federated platforms it
 * includes the server, e.g. Mastodon "109…@mastodon.social", so accounts with
 * the same numeric ID on different servers can coexist.
 */
export type ConnectedAccount = { externalId: string; name: string; username?: string; picture?: string; instance?: string };

export type PostMetrics = { likes: number; comments: number };

// --- Connecting a channel: step-based, not OAuth-only ----------------------
//
//   OAuth redirect (X, LinkedIn)          redirect -> done
//   app-password form (Bluesky)           form -> done
//   instance, then redirect (Mastodon)    form -> redirect -> done
//   sign-in, then page pick (Meta)        redirect -> choose -> done (once per page picked)
//   OAuth redirect (Threads)              redirect -> done

export type FormField = { name: string; label: string; type: 'text' | 'password' | 'url'; required?: boolean; help?: string };

export type ConnectStep =
  /** Send the browser to `url`. The network returns to redirectUri; its query parameters are the next answer. */
  | { kind: 'redirect'; url: string }
  /** Show a form; the submitted values (by field name) are the next answer. `error` re-asks after a bad answer. */
  | { kind: 'form'; title: string; fields: FormField[]; error?: string }
  /**
   * Pick one, e.g. the Facebook page or Instagram account to post as. The answer is `{ choice: <option id> }`.
   * (added) `multiple`: the caller may connect several options: it answers the same `context` once
   * per option chosen, and each answer returns that option's own `done` (its own tokens and account).
   */
  | { kind: 'choose'; title: string; options: { id: string; label: string; picture?: string }[]; multiple?: boolean; error?: string }
  /** Finished: the app encrypts and stores the tokens. */
  | { kind: 'done'; tokens: ChannelTokens; account: ConnectedAccount };

/**
 * `context` is the engine's own state between steps, sealed (encrypted and
 * authenticated) with the engine's secret and valid for 30 minutes. The caller
 * stores it and passes it back unchanged; it cannot read or alter it. Empty when done.
 */
export type ConnectResult = { step: ConnectStep; context: string };

/**
 * redirectUri must end in /integrations/social/<platform> (Postiz builds the
 * platform's redirect from the part before it), be https (http only for
 * localhost) and be registered in the platform app.
 */
export interface Engine {
  /** Checks a post against the platform's rules before it is saved. */
  validate(req: { platform: Platform; post: EnginePost }): Promise<ValidateResult>;
  /** `app` (added): see AppCredentials. */
  publish(req: { channel: ChannelRef; post: EnginePost; app?: AppCredentials }): Promise<PublishResult>;
  /** (added) Carries on a `pending` publish. Pass the same `app` (added) as the publish, if any. */
  continuePublish(req: { channel: ChannelRef; pending: string; app?: AppCredentials }): Promise<PublishResult>;
  /**
   * After an unclear failure: is the post live on the platform? Read-only. `app` (added).
   * (changed) Only `externalId` is looked up. `text` and `since` are still accepted but no longer
   * used: without an id the answer is always `unknown` (a search by text cannot tell a post from
   * another with the same words), so the caller checks such a post by hand.
   * See docs/engine.md#checking-a-post.
   */
  checkStatus(req: { channel: ChannelRef; externalId?: string; text?: string; since?: number; app?: AppCredentials }): Promise<StatusResult>;
  /** Returns new tokens; the app re-encrypts and stores them. Throws EngineError "reconnect" when the platform has no refresh. `app` (added). */
  refreshToken(req: { channel: ChannelRef; app?: AppCredentials }): Promise<ChannelTokens>;
  /** First step of connecting an account. `app` (added): kept, sealed, in `context` for the later steps. */
  connectStart(req: { platform: Platform; redirectUri: string; app?: AppCredentials }): Promise<ConnectResult>;
  /**
   * Takes the answer to the previous step (and its context); returns the next step or `done`.
   * `app` (added): optional, the connect keeps the one it started with; if given, it must be that one.
   */
  connectStep(req: { platform: Platform; redirectUri: string; context: string; answer: Record<string, string>; app?: AppCredentials }): Promise<ConnectResult>;
  /** Posts that could not be read (deleted, no access) are left out. Throws EngineError "not_supported" for platforms without metrics. `app` (added). */
  fetchMetrics(req: { channel: ChannelRef; externalIds: string[]; app?: AppCredentials }): Promise<Record<string, PostMetrics>>;
}

/**
 * What the engine throws (from refreshToken, connectStart/Step, fetchMetrics,
 * and for malformed requests). Over RPC the caller gets an Error whose `name`
 * is "EngineError" and whose `code` is one of these; the message also starts
 * with "[code]". (changed) The message is fixed text, never the platform's
 * words. (added) A `reason` (see Reason) when the platform refused or failed.
 */
export type EngineErrorCode = 'invalid' | 'not_configured' | 'not_supported' | 'expired' | 'reconnect' | 'platform';
