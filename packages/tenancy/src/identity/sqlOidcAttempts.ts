import { IdentityError } from '@mosetta/identity';
import type { IOidcAttempt, IOidcAttemptStore } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';

interface IAttemptRow {
  state: string;
  browser_hash: string;
  nonce: string;
  pkce_verifier: string;
  redirect_uri: string;
  return_to: string;
  expires_at: number;
}

/** The identity service's one-use, browser-bound OIDC attempts over the authoritative registry. */
export class SqlOidcAttempts implements IOidcAttemptStore {
  constructor(private readonly db: ISqlDatabase, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  async create(attempt: IOidcAttempt): Promise<void> {
    try {
      await this.db.batch([
        this.db.prepare('DELETE FROM oidc_attempts WHERE expires_at <= ?').bind(this.now()),
        this.db.prepare('INSERT INTO oidc_attempts (state, browser_hash, nonce, pkce_verifier, redirect_uri, return_to, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(attempt.state, attempt.browserDigest, attempt.nonce, attempt.verifier, attempt.redirectUri, attempt.returnTo, attempt.expiresAt),
      ]);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async consume(state: string, browserDigest: string, now: number): Promise<IOidcAttempt | null> {
    try {
      const row = await this.db.prepare('DELETE FROM oidc_attempts WHERE state = ? AND browser_hash = ? AND expires_at > ? RETURNING *')
        .bind(state, browserDigest, now).first<IAttemptRow>();
      return row ? { state: row.state, browserDigest: row.browser_hash, nonce: row.nonce, verifier: row.pkce_verifier,
        redirectUri: row.redirect_uri, returnTo: row.return_to, expiresAt: row.expires_at } : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
