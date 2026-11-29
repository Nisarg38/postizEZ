// Replaces libraries/helpers/src/auth/auth.service.ts in the engine Worker.
// Postiz encrypts a channel's custom details (the Bluesky login, the Mastodon
// server) before saving them to its database, and decrypts them before each
// post. The engine has no database: the caller keeps those details (encrypted,
// on its side) and passes them in with every call, so inside the engine they
// only live in memory for one request. Encryption here would add nothing, so
// these are identity functions. JWTs and password hashes are not used by any
// vendored provider.
export class AuthService {
  static fixedEncryption(value: string) {
    return value;
  }
  static fixedDecryption(value: string) {
    return value;
  }
  static hashPassword(): never {
    throw new Error('not available in postizEZ');
  }
  static comparePassword(): never {
    throw new Error('not available in postizEZ');
  }
  static signJWT(): never {
    throw new Error('not available in postizEZ');
  }
  static verifyJWT(): never {
    throw new Error('not available in postizEZ');
  }
}
