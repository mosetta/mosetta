import { describe, expect, it } from 'vitest';
import { IdentityAuthorizationCodes, IdentitySecrets } from '../../identity/src/identity';
import { SqlIdentityCodes, SqlIdentitySessions, SqlRegistry } from '../../tenancy/src/tenancy';
import { authorizationCodeContract } from '../identity/authorizationCodeContract';
import { d1Like, migrated } from './sqlite';

async function fixture() {
  const db = migrated();
  const sql = d1Like(db);
  const person = await new SqlRegistry(sql).signIn({ issuer: 'https://oidc.test', subject: 'alice', login: 'Alice' });
  const sessions = new SqlIdentitySessions(sql);
  await sessions.create({ id: 'browser', personId: person.id, kind: 'session', label: 'Browser', createdAt: 1000, expiresAt: 2000, revokedAt: null }, 'a'.repeat(64), null);
  return { db, sessions, store: new SqlIdentityCodes(sql), personId: person.id, sessionId: 'browser', cleanup: () => db.close() };
}

authorizationCodeContract('SQL authorization codes', fixture);

describe('SQL authorization code storage', () => {
  it('stores the code fingerprint and rejects redemption after the parent family is revoked', async () => {
    const f = await fixture();
    try {
      const codes = new IdentityAuthorizationCodes(f.store, () => 1000);
      const verifier = 'v'.repeat(43);
      const issued = await codes.issue({ mode: 'browser', clientId: 'host', redirectUri: 'https://host.test/callback',
        challenge: await IdentityAuthorizationCodes.challenge(verifier), personId: f.personId, sessionId: f.sessionId, label: 'Browser', ceiling: null });
      const rows = f.db.prepare('SELECT * FROM identity_codes').all();
      expect(rows).toHaveLength(1);
      expect(rows[0].hash).toBe(await IdentitySecrets.hash(issued.code));
      expect(JSON.stringify(rows)).not.toContain(issued.code);
      await f.sessions.revoke(f.sessionId, f.personId, 1000);
      await expect(codes.consume(issued.code, 'host', 'https://host.test/callback', verifier, 'browser')).rejects.toMatchObject({ status: 401 });
    } finally {
      f.cleanup();
    }
  });
});
