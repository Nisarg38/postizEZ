// Per-call app credentials (added): one call may use a different developer app
// (X, LinkedIn, Facebook/Instagram) than the engine's own secrets.
//
// Postiz's providers read their app keys from process.env, which is global to
// the isolate, and a Worker isolate runs many calls at once. So process.env is
// replaced, once, by a read-through view: a key in the current call's
// AsyncLocalStorage scope wins, anything else comes from the real environment.
// Nothing is ever written to the shared environment, so another in-flight call
// cannot observe a credential: it sees its own scope or the engine's secrets.
// AsyncLocalStorage follows the call through awaits, timers and fetch, and the
// providers read the keys inside the call (they build their clients per
// method), so each call gets its own keys. test/engine.test.mjs interleaves
// calls with different apps to keep this true across Postiz updates.
//
// If the runtime does not let the view be installed (checked at load), a call
// that passes `app` is refused with not_configured; nothing falls back.
import { AsyncLocalStorage } from 'node:async_hooks';
import { appKeys } from '../../src/platforms';
import { EngineError } from './errors';
import type { AppCredentials, Platform } from './types';

type Scope = Readonly<Record<string, string>>;
const scope = new AsyncLocalStorage<Scope>();
const own = (s: Scope | undefined, k: string | symbol): s is Scope => typeof k === 'string' && !!s && Object.hasOwn(s, k);

let isolated = false;
try {
  const real = process.env;
  const view = new Proxy(real, {
    get: (t, k) => {
      const s = scope.getStore();
      return own(s, k) ? s[k as string] : Reflect.get(t, k);
    },
    has: (t, k) => own(scope.getStore(), k) || Reflect.has(t, k),
    // Writes and deletes go to the real environment, never into a call's scope.
    set: (t, k, v) => Reflect.set(t, k, v),
    deleteProperty: (t, k) => Reflect.deleteProperty(t, k),
  });
  process.env = view;
  const probe = '__POSTIZEZ_ENGINE_PROBE';
  isolated = process.env === view && scope.run({ [probe]: '1' }, () => process.env[probe] === '1') && process.env[probe] === undefined;
} catch {
  isolated = false;
}

/** Whether per-call app credentials can be isolated in this runtime. */
export const perCallAppsAvailable = () => isolated;

/** The current call's value for an app-key variable, if it was given one. */
export const scoped = (name: string): string | undefined => scope.getStore()?.[name];

// Printable ASCII, no spaces: no header or URL injection, and nothing to echo.
const KEY = /^[\x21-\x7e]{1,512}$/;

/**
 * The environment overrides for a call's `app`, or undefined when it has none.
 * Throws EngineError "invalid" for a malformed credential (without echoing it)
 * or for a platform that uses no app keys.
 */
export function appScope(platform: Platform, app: unknown): Scope | undefined {
  if (app === undefined || app === null) return undefined;
  const names = appKeys[platform];
  if (!names?.length) throw new EngineError('invalid', `${platform} uses no app keys; leave app out`);
  const a = app as Partial<AppCredentials>;
  if (typeof app !== 'object' || typeof a.clientId !== 'string' || typeof a.clientSecret !== 'string' || !KEY.test(a.clientId) || !KEY.test(a.clientSecret)) {
    throw new EngineError('invalid', 'app needs clientId and clientSecret: non-empty strings of printable characters without spaces');
  }
  if (!isolated) throw new EngineError('not_configured', 'per-call app credentials are not available in this runtime');
  return Object.freeze({ [names[0]]: a.clientId, [names[1]]: a.clientSecret });
}

/** The credential back out of a scope, to seal it into a connect context. */
export function appOf(platform: Platform, s: Scope | undefined): AppCredentials | undefined {
  const names = appKeys[platform];
  return s && names?.length ? { clientId: s[names[0]], clientSecret: s[names[1]] } : undefined;
}

/** Runs fn with these environment overrides added to the current call's scope (none: as it is). */
export function withEnv<T>(over: Scope | undefined, fn: () => Promise<T>): Promise<T> {
  if (!over || !isolated) return fn();
  return scope.run(Object.freeze({ ...scope.getStore(), ...over }), fn);
}
