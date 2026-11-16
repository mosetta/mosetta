import { describe, expect, it } from 'vitest';
import { SqlOidcAttempts } from '../../tenancy/src/tenancy';
import type { IOidcAttempt } from '../../identity/src/identity';
import { d1Like, migrated } from './sqlite';

const attempt: IOidcAttempt = { state: 'state', browserDigest: 'browser-hash', nonce: 'nonce', verifier: 'private-pkce-verifier',
  redirectUri: 'https://auth.test/callback/oidc', returnTo: '/workbench', expiresAt: 1200 };

describe('authoritative SQL OIDC attempts', () => {
  it('returns an unexpired browser-bound attempt at most once', async () => {
    const db = migrated();
    try {
      const store = new SqlOidcAttempts(d1Like(db), () => 1000);
      await store.create(attempt);
      expect(await store.consume(attempt.state, 'wrong-browser', 1000)).toBeNull();
      const results = await Promise.all([store.consume(attempt.state, attempt.browserDigest, 1000), store.consume(attempt.state, attempt.browserDigest, 1000)]);
      expect(results.filter(Boolean)).toEqual([attempt]);
      expect(await store.consume(attempt.state, attempt.browserDigest, 1000)).toBeNull();
    } finally {
      db.close();
    }
  });

  it('expires exactly at the deadline and cleans old attempts during the next creation', async () => {
    const db = migrated();
    try {
      const store = new SqlOidcAttempts(d1Like(db), () => 1000);
      await store.create(attempt);
      expect(await store.consume(attempt.state, attempt.browserDigest, 1200)).toBeNull();
      const later = new SqlOidcAttempts(d1Like(db), () => 1200);
      await later.create({ ...attempt, state: 'new', expiresAt: 1500 });
      expect(db.prepare('SELECT state FROM oidc_attempts').all().map((row) => row.state)).toEqual(['new']);
    } finally {
      db.close();
    }
  });

  it('does not replace an existing attempt and translates storage failures without leaking the verifier', async () => {
    const db = migrated();
    try {
      const store = new SqlOidcAttempts(d1Like(db), () => 1000);
      await store.create(attempt);
      await expect(store.create({ ...attempt, verifier: 'attacker' })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
      expect(await store.consume(attempt.state, attempt.browserDigest, 1000)).toEqual(attempt);
      db.exec('DROP TABLE oidc_attempts');
      await expect(store.consume(attempt.state, attempt.browserDigest, 1000)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    } finally {
      db.close();
    }
  });
});
