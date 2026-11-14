// THE CONTRACT every access adapter keeps — tokens and the CLI's sign-in requests — run against each
// adapter, like the registry's.
import { describe, expect, it } from 'vitest';
import type { IAccessRegistry, IPerson } from '../../tenancy/src/tenancy';

const LATER = '2099-01-01T00:00:00.000Z';
const NOW = '2026-10-13T12:00:00.000Z';
const PAST = '2026-01-01T00:00:00.000Z';

/** an adapter and two people it may name — over SQL they are in its registry */
export interface IAccessWorld {
  readonly access: IAccessRegistry;
  readonly alice: IPerson;
  readonly bob: IPerson;
}

export function describeAccessContract(name: string, make: () => Promise<IAccessWorld> | IAccessWorld) {
  describe(`${name}: the access contract`, () => {
    it('a token is found by its hash only; its owner lists and revokes it, nobody else', async () => {
      const { access, alice, bob } = await make();
      const first = await access.createToken({ user: alice, label: 'CLI on studio', hash: 'h1', expiresAt: LATER });
      const second = await access.createToken({ user: alice, label: 'CI of acme', hash: 'h2', expiresAt: LATER });
      await access.createToken({ user: bob, label: 'bob\'s', hash: 'h3', expiresAt: LATER });
      expect(first).toMatchObject({ user: { id: alice.id, via: 'github', login: 'alice' }, label: 'CLI on studio', expiresAt: LATER, lastUsedAt: null });
      expect((await access.tokenByHash('h2'))?.id).toBe(second.id);
      expect(await access.tokenByHash('nope')).toBeNull();
      expect((await access.tokensOf({ id: alice.id })).map((t) => t.label), 'newest first').toEqual(['CI of acme', 'CLI on studio']);
      expect(await access.revokeToken(bob, first.id), 'not bob\'s to revoke').toBe(false);
      expect(await access.revokeToken(alice, first.id)).toBe(true);
      expect(await access.tokenByHash('h1'), 'revoked is gone').toBeNull();
      expect(await access.revokeToken(alice, first.id)).toBe(false);
    });

    it('a token remembers when it was last used', async () => {
      const { access, alice } = await make();
      const token = await access.createToken({ user: alice, label: 't', hash: 'h', expiresAt: LATER });
      await access.touchToken(token.id, NOW);
      expect((await access.tokenByHash('h'))?.lastUsedAt).toBe(NOW);
    });

    it('a sign-in request: a taken code is refused, the person approves it once, the CLI takes it once', async () => {
      const { access, alice, bob } = await make();
      expect(await access.createSignInRequest({ userCode: 'BCDF-GHJK', pollHash: 'p1', label: 'CLI on studio', expiresAt: LATER })).toBe(true);
      expect(await access.createSignInRequest({ userCode: 'BCDF-GHJK', pollHash: 'p2', label: 'other', expiresAt: LATER }), 'the code is taken').toBe(false);
      expect(await access.signInRequest('BCDF-GHJK', NOW)).toMatchObject({ userCode: 'BCDF-GHJK', label: 'CLI on studio', approvedBy: null });
      expect(await access.takeSignInRequest('p1', NOW)).toEqual({ status: 'pending' });
      expect(await access.approveSignInRequest('BCDF-GHJK', alice, NOW)).toBe(true);
      expect(await access.approveSignInRequest('BCDF-GHJK', bob, NOW), 'approved once').toBe(false);
      expect(await access.takeSignInRequest('nope', NOW)).toEqual({ status: 'unknown' });
      expect(await access.takeSignInRequest('p1', NOW)).toEqual({ status: 'approved', user: { id: alice.id, via: 'github', login: 'alice' }, label: 'CLI on studio' });
      expect(await access.takeSignInRequest('p1', NOW), 'taken once').toEqual({ status: 'unknown' });
      expect(await access.signInRequest('BCDF-GHJK', NOW)).toBeNull();
    });

    it('an expired request is neither shown, nor approved, nor taken', async () => {
      const { access, alice } = await make();
      await access.createSignInRequest({ userCode: 'MNPQ-RSTV', pollHash: 'p', label: 'CLI', expiresAt: PAST });
      expect(await access.signInRequest('MNPQ-RSTV', NOW)).toBeNull();
      expect(await access.approveSignInRequest('MNPQ-RSTV', alice, NOW)).toBe(false);
      expect(await access.takeSignInRequest('p', NOW)).toEqual({ status: 'unknown' });
    });
  });
}
