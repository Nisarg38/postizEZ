// postizEZ engine: a stateless RPC Worker for embedding postizEZ's publishing
// in another Worker. Reached only through a service binding (entrypoint
// "Engine"); it has no storage bindings and no public address. Channel tokens
// and media URLs arrive with each call and are never kept; the state a
// multi-step call needs is sealed and handed back to the caller.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { appScope, withEnv } from './appkeys';
import { clean, log, withQuiet } from './errors';
import { httpOf, reasonOf } from './reasons';
import { EngineError } from './errors';
import { requireSecret } from './seal';
import { ENGINE_PLATFORMS, accountOf, lastSignal, platformOf, providerFor, requestCount, tracked } from './platforms';
import { validatePost, withDefaults } from '../../src/platforms';
import { connectStart, connectStep } from './connect';
import { NO_ID, checkStatus, fetchMetrics } from './lookup';
import { continuePublish, postOf, publish, refreshToken } from './publish';
import type * as T from './types';

export type * from './types';

/**
 * Runs one call with a single log line of method, platform and outcome. The
 * call's messages are the engine's own fixed text; what it hands back (ids,
 * URLs, profile fields, tokens) is checked against every credential the call
 * knows (see clean). Requests it makes are tracked, so a refusal's HTTP status
 * and provider code can give the reason.
 */
async function call<R>(method: string, platform: unknown, fn: () => Promise<R>, outcome: (r: R) => string = () => 'ok', app?: unknown, channel?: unknown): Promise<R> {
  return withQuiet(channelValues(channel), () => tracked(() => run(method, platform, fn, outcome, app)));
}

/** A channel's credentials, checked against what the call returns: its tokens (and their parts) and app password. */
function channelValues(channel: unknown): unknown[] {
  const t: any = channel && typeof channel === 'object' ? (channel as any).tokens : undefined;
  if (!t || typeof t !== 'object') return [];
  const access = typeof t.accessToken === 'string' ? t.accessToken : '';
  return [access, ...access.split(/:|___/), t.refreshToken, t.extra?.appPassword].filter((v) => typeof v === 'string');
}

async function run<R>(method: string, platform: unknown, fn: () => Promise<R>, outcome: (r: R) => string, app?: unknown): Promise<R> {
  const p = typeof platform === 'string' && (ENGINE_PLATFORMS as string[]).includes(platform) ? platform : 'unknown';
  const secret = app && typeof app === 'object' && typeof (app as any).clientSecret === 'string' ? (app as any).clientSecret as string : '';
  try {
    const r = clean(await fn(), secret);
    log(method, p, outcome(r));
    return r;
  } catch (err: any) {
    // Why it failed, for whoever reads the log: the reason, the last refused request's HTTP status, how many
    // requests the call made, the provider's error code, the refused request's host and path, the plain words of its answer (wordsOf: nothing token-like), and the engine's own fixed text.
    const detail = `:${err instanceof EngineError ? err.reason ?? '-' : reasonOf(lastSignal(), err)}:http${lastSignal()?.status ?? '-'}:c${lastSignal()?.code ?? '-'}-${lastSignal()?.subcode ?? '-'}:n${requestCount()}:${String(lastSignal()?.at ?? '-').replace(/[^\w.]/g, '_')}:w.${lastSignal()?.words || '-'}`;
    log(method, p, err instanceof EngineError ? `error:${err.code}${detail}:${String(err.message).replace(/^\[\w+\]\s*/, '').replace(/\s+/g, '_')}` : `error${detail}`);
    if (err instanceof EngineError) throw err;
    // Not the engine's own error: its message may hold the platform's words, so it is not passed on.
    throw new EngineError('platform', `${p} call failed${httpOf(lastSignal())}`, reasonOf(lastSignal(), err));
  }
}

/** The request's per-call app credential as environment overrides (none: undefined). */
const keysOf = (platform: unknown, app: unknown) => appScope(platformOf(platform), app);

const req = <R>(r: R): R => {
  if (!r || typeof r !== 'object') throw new EngineError('invalid', 'expected a request object');
  return r;
};

export class Engine extends WorkerEntrypoint<Env> implements T.Engine {
  validate(r: { platform: T.Platform; post: T.EnginePost }): Promise<T.ValidateResult> {
    return call('validate', r?.platform, async () => {
      const platform = platformOf(req(r).platform);
      const post = postOf(platform, r.post);
      const errors = await validatePost(platform, { text: post.text, media: post.media, settings: withDefaults(platform, post.settings) });
      return errors.length ? { ok: false, errors } : { ok: true };
    }, (v) => (v.ok ? 'ok' : 'invalid'));
  }

  publish(r: { channel: T.ChannelRef; post: T.EnginePost; app?: T.AppCredentials }): Promise<T.PublishResult> {
    return call('publish', r?.channel?.platform, async () => {
      // Bad requests are answers, not exceptions: nothing was sent.
      let keys;
      try {
        requireSecret(this.env);
        accountOf(req(r).channel);
        postOf(r.channel.platform, r.post);
        keys = keysOf(r.channel.platform, r.app);
        providerFor(r.channel.platform, this.env as any, keys);
      } catch (err) {
        if (err instanceof EngineError) return { status: 'failed', error: err.message, code: 'invalid' } as T.PublishResult;
        throw err;
      }
      return publish(this.env, r.channel, r.post, keys);
    }, (v) => v.status, r?.app, r?.channel);
  }

  continuePublish(r: { channel: T.ChannelRef; pending: string; app?: T.AppCredentials }): Promise<T.PublishResult> {
    return call('continuePublish', r?.channel?.platform, () => continuePublish(this.env, req(r).channel, r.pending, keysOf(r.channel?.platform, r.app)), (v) => v.status, r?.app, r?.channel);
  }

  checkStatus(r: { channel: T.ChannelRef; externalId?: string; text?: string; since?: number; app?: T.AppCredentials }): Promise<T.StatusResult> {
    return call('checkStatus', r?.channel?.platform, async () => {
      // Without a post id the answer is unknown, whatever the rest of the request holds: nothing is read.
      if (!r || typeof r !== 'object' || r.externalId === undefined || r.externalId === null || r.externalId === '') return { status: 'unknown', error: NO_ID } as T.StatusResult;
      const keys = keysOf(req(r).channel?.platform, r.app);
      return withEnv(keys, () => checkStatus(this.env, r.channel, r.externalId));
    }, (v) => v.status, r?.app, r?.channel);
  }

  refreshToken(r: { channel: T.ChannelRef; app?: T.AppCredentials }): Promise<T.ChannelTokens> {
    return call('refreshToken', r?.channel?.platform, () => refreshToken(this.env, req(r).channel, keysOf(r.channel?.platform, r.app)), undefined, r?.app, r?.channel);
  }

  connectStart(r: { platform: T.Platform; redirectUri: string; app?: T.AppCredentials }): Promise<T.ConnectResult> {
    return call('connectStart', r?.platform, () => connectStart(this.env, req(r).platform, r.redirectUri, r.app), (v) => v.step.kind, r?.app);
  }

  connectStep(r: { platform: T.Platform; redirectUri: string; context: string; answer: Record<string, string>; app?: T.AppCredentials }): Promise<T.ConnectResult> {
    return call('connectStep', r?.platform, () => connectStep(this.env, req(r).platform, r.redirectUri, r.context, r.answer, r.app), (v) => v.step.kind, r?.app);
  }

  fetchMetrics(r: { channel: T.ChannelRef; externalIds: string[]; app?: T.AppCredentials }): Promise<Record<string, T.PostMetrics>> {
    return call('fetchMetrics', r?.channel?.platform, async () => {
      const keys = keysOf(req(r).channel?.platform, r.app);
      return withEnv(keys, () => fetchMetrics(this.env, r.channel, r.externalIds));
    }, undefined, r?.app, r?.channel);
  }
}

/** No public surface: every HTTP request gets a 404. Use the Engine entrypoint over a service binding. */
export default {
  async fetch(): Promise<Response> {
    return new Response('not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
