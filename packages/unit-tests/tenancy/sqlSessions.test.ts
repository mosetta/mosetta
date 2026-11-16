import { describe, expect, it } from 'vitest';
import { AccessKeyRepository, AccessPassPolicy, IdentitySessionManager } from '../../identity/src/identity';
import { exportJWK, generateKeyPair } from 'jose';
import { SqlIdentitySessions, SqlRegistry } from '../../tenancy/src/tenancy';
import { sessionContract } from '../identity/sessionContract';
import { d1Like, migrated } from './sqlite';

sessionContract('SqlIdentitySessions over SQLite', async () => {
  const db = migrated();
  const sql = d1Like(db);
  const registry = new SqlRegistry(sql);
  const alice = await registry.signIn({ issuer: 'https://oidc.test/', subject: '1', login: 'alice' });
  const bob = await registry.signIn({ issuer: 'https://oidc.test/', subject: '2', login: 'bob' });
  return { store: new SqlIdentitySessions(sql), alice: alice.id, bob: bob.id, cleanup: () => db.close() };
});

describe('SQL refresh storage', () => {
  it('stores only SHA-256 fingerprints and keeps consumed values recognizable', async () => {
    const db = migrated();
    try {
      const sql = d1Like(db);
      const alice = await new SqlRegistry(sql).signIn({ issuer: 'https://oidc.test/', subject: '1', login: 'alice' });
      const pair = await generateKeyPair('ES256', { extractable: true });
      const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK(pair.privateKey), kid: 'storage' }] }, 'storage');
      const manager = new IdentitySessionManager(new AccessPassPolicy({ issuer: 'https://auth.test', audience: 'mosetta:test' }), keys, new SqlIdentitySessions(sql), () => 1000);
      const first = await manager.open({ personId: alice.id, kind: 'session', label: 'Browser' });
      const second = await manager.refresh(first.refreshToken);
      const rows = db.prepare('SELECT * FROM identity_refresh').all();
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => typeof row.hash === 'string' && /^[a-f0-9]{64}$/.test(row.hash))).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(first.refreshToken);
      expect(JSON.stringify(rows)).not.toContain(second.refreshToken);
      expect(rows.filter((row) => row.used_at !== null)).toHaveLength(1);
      expect(rows.filter((row) => row.previous_hash !== null)).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
