// The engine's secrets and vars. It has no storage bindings (see docs/engine.md).
interface Env {
  /** Seals connect context and pending publishes. At least 32 characters: openssl rand -hex 32 */
  ENGINE_SECRET?: string;
  FACEBOOK_APP_ID?: string;
  FACEBOOK_APP_SECRET?: string;
  X_API_KEY?: string;
  X_API_SECRET?: string;
  /** X's OAuth 2.0 client: when both are set, X channels connect with OAuth 2.0 (see src/xoauth.ts). */
  X_CLIENT_ID?: string;
  X_CLIENT_SECRET?: string;
  LINKEDIN_CLIENT_ID?: string;
  LINKEDIN_CLIENT_SECRET?: string;
  /** Meta's Threads use case has its own app id and secret (not the Facebook app's). */
  THREADS_APP_ID?: string;
  THREADS_APP_SECRET?: string;
}
