import { describe, expect, it } from 'vitest';
import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, IdentitySessionManager } from '../../identity/src/identity';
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

describe('one-snapshot SQL current identity family', () => {
  async function fixture(depth = 2) {
    const db = migrated();
    const raw = d1Like(db);
    const queries: string[] = [];
    const sql = { prepare: (text: string) => {
      queries.push(text); return raw.prepare(text);
    }, batch: raw.batch };
    const person = await new SqlRegistry(sql).signIn({ issuer: 'https://oidc.test/', subject: 'family', login: 'Family fixture' });
    const pair = await generateKeyPair('ES256', { extractable: true });
    const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK(pair.privateKey), kid: 'family' }] }, 'family');
    const policy = new AccessPassPolicy({ issuer: 'https://auth.test', audience: 'mosetta:test' });
    const store = new SqlIdentitySessions(sql);
    const manager = new IdentitySessionManager(policy, keys, store, () => 1000);
    const verifier = new AccessPassVerifier(policy, keys, () => 1000);
    const root = await manager.open({ personId: person.id, kind: 'program', label: 'Family',
      grant: { id: 'root', ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] } });
    const issuer = new AccessPassIssuer(policy, keys, () => 1000);
    let proof = await verifier.verify(root.accessToken);
    for (let index = 0; index < depth; index += 1) {
      const id = 'child-' + index;
      await store.createGrant({ id, personId: person.id, sessionId: root.sessionId, kind: 'delegated', audience: policy.audience,
        ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }], issuedAt: 1000, expiresAt: root.expiresAt,
        revokedAt: null, parentId: proof.grantId, parentTokenId: proof.tokenId });
      proof = await verifier.verify(await issuer.issue({ personId: person.id, sessionId: root.sessionId, kind: 'delegated',
        grantId: id, sessionExpiresAt: root.sessionExpiresAt, parent: proof, via: ['family'] }));
    }
    queries.length = 0;
    return { db, manager, verifier, store, person, proof, queries, identity: new CurrentIdentity(store, store, () => 1_000_000) };
  }

  it('reads a browser session without a grant traversal, retaining scope, kind and revocation checks', async () => {
    const f = await fixture();
    try {
      const browser = await f.manager.open({ personId: f.person.id, kind: 'session', label: 'Browser' });
      const proof = await f.verifier.verify(browser.accessToken);
      f.queries.length = 0;
      expect(await f.identity.read(proof)).toMatchObject({ session: { id: browser.sessionId, kind: 'session' }, grants: [] });
      expect(f.queries).toEqual([SqlIdentitySessions.sessionStatement]);
      expect(f.queries[0]).not.toContain('identity_grants');
      expect(await f.store.readFamily('missing')).toEqual({ session: null, grants: [] });
      await expect(f.identity.read({ ...proof, sessionId: f.proof.sessionId })).rejects.toMatchObject({ code: 'INVALID_PASS' });
      await f.store.revoke(browser.sessionId, f.person.id, 1000);
      f.queries.length = 0;
      await expect(f.identity.read(proof)).rejects.toMatchObject({ code: 'INVALID_PASS' });
      expect(f.queries).toEqual([SqlIdentitySessions.sessionStatement]);
    } finally {
      f.db.close();
    }
  });

  it.each([0, 2, 8])('reads a signed program/delegated family of depth %s with one fresh SQL statement', async (depth) => {
    const f = await fixture(depth);
    try {
      const status = await f.identity.read(f.proof);
      expect(status.session).toMatchObject({ id: f.proof.sessionId, kind: 'program', revokedAt: null });
      expect(status.grants.map(one => one.id)).toEqual([
        ...Array.from({ length: depth }, (_, index) => 'child-' + (depth - 1 - index)), 'root',
      ]);
      expect(status.grants[0]).toMatchObject({ ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] });
      expect(f.queries).toHaveLength(1); expect(f.queries[0]).toMatch(/^WITH RECURSIVE chain/);
      f.db.prepare('UPDATE identity_sessions SET revoked_at=created_at WHERE id=?').run(f.proof.sessionId);
      f.queries.length = 0;
      await expect(f.identity.read(f.proof)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
      expect(f.queries).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  it('retains ancestor revocation without revoking the program session', async () => {
    const f = await fixture();
    try {
      await f.store.revokeGrant('child-0', f.person.id, 1000);
      expect((await f.store.read(f.proof.sessionId))?.revokedAt).toBeNull();
      f.queries.length = 0;
      await expect(f.identity.read(f.proof)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
      expect(f.queries).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  it.each(['not-json', '{}', '[{"projectId":"project","permission":"*","scopeId":"common"}]',
    '[{"projectId":"project","permission":"content.read","scopeId":"common"},{"projectId":"project","permission":"content.read","scopeId":"common"}]'])(
    'preserves invalid-pass rejection of malformed ancestor consent %s', async (ceiling) => {
      const f = await fixture();
      try {
        f.db.prepare('UPDATE identity_grants SET ceiling=? WHERE id=?').run(ceiling, 'child-0');
        await expect(f.identity.read(f.proof)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
        expect(f.queries).toHaveLength(1);
      } finally {
        f.db.close();
      }
    });

  it.each(['session-created', 'session-expires', 'grant-issued', 'grant-expires'])('rejects fractional %s timestamps from raw SQLite rows', async (field) => {
    const f = await fixture();
    try {
      if (field === 'session-created') f.db.prepare('UPDATE identity_sessions SET created_at=created_at-0.5 WHERE id=?').run(f.proof.sessionId);
      if (field === 'session-expires') f.db.prepare('UPDATE identity_sessions SET expires_at=expires_at+0.5 WHERE id=?').run(f.proof.sessionId);
      if (field === 'grant-issued') f.db.prepare('UPDATE identity_grants SET issued_at=issued_at-0.5 WHERE id=?').run('child-0');
      if (field === 'grant-expires') f.db.prepare('UPDATE identity_grants SET expires_at=expires_at+0.5 WHERE id=?').run('child-0');
      await expect(f.identity.read(f.proof)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
      expect(f.queries).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  it.each(['cycle', 'missing-parent', 'too-deep'])('fails closed on a %s chain without extra SQL or recursion beyond nine rows', async (change) => {
    const f = await fixture(change === 'too-deep' ? 8 : 2);
    try {
      if (change === 'cycle') f.db.prepare('UPDATE identity_grants SET parent_id=? WHERE id=?').run('child-1', 'child-0');
      if (change === 'missing-parent') {
        // Simulate a corrupt retained database; the production schema still enforces its FK.
        f.db.exec('PRAGMA foreign_keys=OFF');
        f.db.prepare('DELETE FROM identity_grants WHERE id=?').run('root');
        f.db.exec('PRAGMA foreign_keys=ON');
      }
      if (change === 'too-deep') {
        await f.store.createGrant({ id: 'extra', personId: f.person.id, sessionId: f.proof.sessionId, kind: 'delegated',
          audience: f.proof.audience, ceiling: [], issuedAt: 1000, expiresAt: f.proof.expiresAt, revokedAt: null,
          parentId: 'root', parentTokenId: 'retained-parent' });
        f.db.prepare('UPDATE identity_grants SET parent_id=? WHERE id=?').run('extra', 'child-0');
      }
      f.queries.length = 0;
      await expect(f.identity.read(f.proof)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
      expect(f.queries).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  it('returns missing sessions and leaves absent grants invalid without a second lookup', async () => {
    const f = await fixture();
    try {
      expect(await f.store.readFamily('missing', f.proof.grantId)).toEqual({ session: null, grants: [] });
      f.db.prepare('DELETE FROM identity_grants WHERE id=?').run(f.proof.grantId!);
      f.queries.length = 0;
      await expect(f.identity.read(f.proof)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
      expect(f.queries).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });
});
