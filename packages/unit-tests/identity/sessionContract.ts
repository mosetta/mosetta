import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import type { JWK } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, IdentitySecrets, IdentitySessionManager } from '../../identity/src/identity';
import type { IIdentityGrants, IIdentitySessions } from '../../identity/src/identity';

const start = 1_800_000_000;
let jwk: JWK;
const policy = new AccessPassPolicy({ issuer: 'https://auth.test', audience: 'mosetta:test' });

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  jwk = { ...await exportJWK(pair.privateKey), kid: 'sessions', alg: 'ES256', use: 'sig' };
});

export function sessionContract(name: string, make: () => Promise<{ store: IIdentitySessions & IIdentityGrants; alice: string; bob: string; cleanup?: () => void }> | { store: IIdentitySessions & IIdentityGrants; alice: string; bob: string; cleanup?: () => void }) {
  describe(`${name}: identity sessions`, () => {
    async function fixture(ttl = 30 * 86400) {
      const given = await make();
      let now = start;
      const keys = new AccessKeyRepository({ keys: [jwk] }, 'sessions');
      const manager = new IdentitySessionManager(policy, keys, given.store, () => now, ttl);
      const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()), () => now);
      return { ...given, manager, verifier, advance: (seconds: number) => {
        now += seconds;
      } };
    }

    it('issues short access with a hashed refresh and keeps the absolute family deadline', async () => {
      const f = await fixture();
      try {
        const first = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Browser' });
        expect(first.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(first.sessionExpiresAt).toBe(start + 30 * 86400);
        expect(first.expiresAt).toBe(start + 600);
        const proof = await f.verifier.verify(first.accessToken);
        expect(proof).toMatchObject({ personId: f.alice, sessionId: first.sessionId, kind: 'session' });
        f.advance(86400);
        const next = await f.manager.refresh(first.refreshToken);
        expect(next.sessionId).toBe(first.sessionId);
        expect(next.refreshToken).not.toBe(first.refreshToken);
        expect(next.sessionExpiresAt).toBe(first.sessionExpiresAt);
        expect(next.expiresAt).toBe(start + 86400 + 600);
        expect((await f.verifier.verify(next.accessToken)).tokenId).not.toBe(proof.tokenId);
        expect(await f.store.read(first.sessionId)).toMatchObject({ createdAt: start, expiresAt: first.sessionExpiresAt, revokedAt: null });
      } finally {
        f.cleanup?.();
      }
    });

    it('clips access to the configured session end and refuses refresh exactly at expiry', async () => {
      const f = await fixture(650);
      try {
        const first = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Short browser' });
        f.advance(600);
        const last = await f.manager.refresh(first.refreshToken);
        expect(last.expiresAt).toBe(start + 650);
        expect((await f.verifier.verify(last.accessToken)).expiresAt).toBe(start + 650);
        f.advance(50);
        await expect(f.manager.refresh(last.refreshToken)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
        await expect(f.verifier.verify(last.accessToken)).rejects.toMatchObject({ code: 'INVALID_PASS' });
      } finally {
        f.cleanup?.();
      }
    });

    it('reusing any consumed refresh revokes the family and all of its later replacements', async () => {
      const f = await fixture();
      try {
        const first = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Browser' });
        const another = await f.manager.open({ personId: f.bob, kind: 'session', label: 'Other browser' });
        const second = await f.manager.refresh(first.refreshToken);
        const third = await f.manager.refresh(second.refreshToken);
        f.advance(10);
        await expect(f.manager.refresh(first.refreshToken)).rejects.toMatchObject({ status: 401 });
        expect((await f.store.read(first.sessionId))?.revokedAt).toBe(start + 10);
        await expect(f.manager.refresh(third.refreshToken)).rejects.toMatchObject({ status: 401 });
        expect((await f.manager.refresh(another.refreshToken)).sessionId).toBe(another.sessionId);
        // A signature is still proof of issuance; current authorization must check this revocation.
        expect((await f.verifier.verify(third.accessToken)).sessionId).toBe(first.sessionId);
      } finally {
        f.cleanup?.();
      }
    });

    it('never gives parallel refreshes two usable descendants', async () => {
      const f = await fixture();
      try {
        const first = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Browser' });
        const raced = await Promise.allSettled([f.manager.refresh(first.refreshToken), f.manager.refresh(first.refreshToken)]);
        expect(raced.filter((result) => result.status === 'fulfilled').length).toBeLessThanOrEqual(1);
        expect((await f.store.read(first.sessionId))?.revokedAt).toBe(start);
        for (const result of raced) {
          if (result.status === 'fulfilled') await expect(f.manager.refresh(result.value.refreshToken)).rejects.toMatchObject({ status: 401 });
        }
      } finally {
        f.cleanup?.();
      }
    });

    it('gives trusted browser hosts independent refreshes under the original family and deadline', async () => {
      const f = await fixture();
      try {
        const root = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Browser' });
        f.advance(86400);
        const branch = await f.manager.branch(root.sessionId, f.alice);
        expect(branch.sessionId).toBe(root.sessionId);
        expect(branch.sessionExpiresAt).toBe(root.sessionExpiresAt);
        expect(branch.expiresAt).toBe(start + 86400 + 600);
        expect(branch.refreshToken).not.toBe(root.refreshToken);
        expect((await f.verifier.verify(branch.accessToken)).kind).toBe('session');
        const refreshedRoot = await f.manager.refresh(root.refreshToken);
        const refreshedBranch = await f.manager.refresh(branch.refreshToken);
        expect(refreshedRoot.sessionId).toBe(refreshedBranch.sessionId);
        await expect(f.manager.refresh(root.refreshToken)).rejects.toMatchObject({ status: 401 });
        await expect(f.manager.refresh(refreshedBranch.refreshToken)).rejects.toMatchObject({ status: 401 });
      } finally {
        f.cleanup?.();
      }
    });

    it('refuses browser branches for programs, another person, and revoked or expired families', async () => {
      const f = await fixture(100);
      try {
        const root = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Browser' });
        const program = await f.manager.open({ personId: f.alice, kind: 'program', label: 'Program', grant: { id: 'no-browser', ceiling: [] } });
        await expect(f.manager.branch(root.sessionId, f.bob)).rejects.toMatchObject({ status: 401 });
        await expect(f.manager.branch(program.sessionId, f.alice)).rejects.toMatchObject({ status: 401 });
        await f.store.revoke(root.sessionId, f.alice, start);
        await expect(f.manager.branch(root.sessionId, f.alice)).rejects.toMatchObject({ status: 401 });
        const expiring = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Expiring' });
        f.advance(100);
        await expect(f.manager.branch(expiring.sessionId, f.alice)).rejects.toMatchObject({ status: 401 });
      } finally {
        f.cleanup?.();
      }
    });

    it('retains the exact public client across refreshes and recognizes consumed fingerprints', async () => {
      const f = await fixture();
      try {
        const program = await f.manager.open({ personId: f.alice, kind: 'program', clientId: 'public-client',
          label: 'OAuth client', grant: { id: 'client-consent', ceiling: [] } });
        const next = await f.manager.refresh(program.refreshToken);
        expect(await f.store.readRefresh(await IdentitySecrets.hash(program.refreshToken))).toMatchObject({ id: program.sessionId, clientId: 'public-client' });
        expect(await f.store.readRefresh(await IdentitySecrets.hash(next.refreshToken))).toMatchObject({ id: program.sessionId, clientId: 'public-client' });
        expect(await f.store.readRefresh('unknown')).toBeNull();
        await expect(f.manager.open({ personId: f.alice, kind: 'session', label: 'Browser', clientId: 'public-client' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
      } finally {
        f.cleanup?.();
      }
    });

    it('keeps a program consent reference unchanged across rotation', async () => {
      const f = await fixture();
      try {
        const first = await f.manager.open({ personId: f.alice, kind: 'program', grant: { id: 'immutable-consent', ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] }, label: 'CLI' });
        const next = await f.manager.refresh(first.refreshToken);
        expect(await f.verifier.verify(next.accessToken)).toMatchObject({ personId: f.alice, kind: 'program', grantId: 'immutable-consent' });
        expect(await f.store.read(first.sessionId)).toMatchObject({ kind: 'program', grantId: 'immutable-consent' });
        expect(await f.store.grant('immutable-consent')).toMatchObject({ personId: f.alice, sessionId: first.sessionId, audience: policy.audience,
          kind: 'program', ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }], revokedAt: null });
      } finally {
        f.cleanup?.();
      }
    });

    it('revokes the program consent and its refresh family without changing another person', async () => {
      const f = await fixture();
      try {
        const program = await f.manager.open({ personId: f.alice, kind: 'program', grant: { id: 'program-consent', ceiling: [] }, label: 'Program' });
        expect(await f.store.revokeGrant('program-consent', f.bob, start + 10)).toBe(false);
        expect(await f.store.revokeGrant('program-consent', f.alice, start + 20)).toBe(true);
        expect((await f.store.grant('program-consent'))?.revokedAt).toBe(start + 20);
        expect((await f.store.read(program.sessionId))?.revokedAt).toBe(start + 20);
        await expect(f.manager.refresh(program.refreshToken)).rejects.toMatchObject({ status: 401 });
      } finally {
        f.cleanup?.();
      }
    });

    it('creates the program consent and family atomically and keeps their ceiling immutable', async () => {
      const f = await fixture();
      try {
        const ceiling = [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }];
        const program = await f.manager.open({ personId: f.alice, kind: 'program', grant: { id: 'atomic-consent', ceiling }, label: 'Program' });
        ceiling.push({ projectId: 'project', permission: 'content.edit', scopeId: 'blog' });
        expect((await f.store.grant('atomic-consent'))?.ceiling).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
        await expect(f.manager.open({ personId: f.alice, kind: 'program', grant: { id: 'atomic-consent', ceiling: [] }, label: 'Collision' })).rejects.toMatchObject({ status: 503 });
        expect((await f.store.list(f.alice)).map((one) => one.id)).toEqual([program.sessionId]);
      } finally {
        f.cleanup?.();
      }
    });

    it('binds delegated records to an active original family and never reuses their IDs', async () => {
      const f = await fixture();
      try {
        const browser = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Browser' });
        const delegated = { id: 'child', personId: f.alice, sessionId: browser.sessionId, kind: 'delegated' as const,
          audience: 'external:receiver', ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }],
          issuedAt: start, expiresAt: start + 600, revokedAt: null, parentTokenId: 'verified-parent' };
        await expect(f.store.createGrant({ ...delegated, personId: f.bob })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
        await f.store.createGrant(delegated);
        await expect(f.store.createGrant(delegated)).rejects.toMatchObject({ status: 503 });
        expect(await f.store.grant('child')).toEqual(delegated);
        await f.store.revoke(browser.sessionId, f.alice, start + 1);
        await expect(f.store.createGrant({ ...delegated, id: 'later' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
      } finally {
        f.cleanup?.();
      }
    });

    it('lists only the requested person and revokes only their own family, idempotently', async () => {
      const f = await fixture();
      try {
        const alice = await f.manager.open({ personId: f.alice, kind: 'session', label: 'Alice browser' });
        const bob = await f.manager.open({ personId: f.bob, kind: 'session', label: 'Bob browser' });
        expect((await f.store.list(f.alice)).map((one) => one.id)).toEqual([alice.sessionId]);
        expect(await f.store.revoke(alice.sessionId, f.bob, start + 10)).toBe(false);
        expect(await f.store.revoke(alice.sessionId, f.alice, start + 20)).toBe(true);
        expect(await f.store.revoke(alice.sessionId, f.alice, start + 30)).toBe(true);
        expect((await f.store.read(alice.sessionId))?.revokedAt).toBe(start + 20);
        await expect(f.manager.refresh(alice.refreshToken)).rejects.toMatchObject({ status: 401 });
        expect((await f.manager.refresh(bob.refreshToken)).sessionId).toBe(bob.sessionId);
      } finally {
        f.cleanup?.();
      }
    });

    it('rejects malformed or unknown refresh and inconsistent consent kinds', async () => {
      const f = await fixture();
      try {
        await expect(f.manager.refresh('')).rejects.toMatchObject({ status: 401 });
        await expect(f.manager.refresh('x'.repeat(16384))).rejects.toMatchObject({ status: 401 });
        await expect(f.manager.refresh(IdentitySecrets.random())).rejects.toMatchObject({ status: 401 });
        await expect(f.manager.open({ personId: f.alice, kind: 'program', label: 'Missing consent' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
        await expect(f.manager.open({ personId: f.alice, kind: 'session', label: 'Wrong consent', grant: { id: 'wrong', ceiling: [] } })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
      } finally {
        f.cleanup?.();
      }
    });
  });
}
