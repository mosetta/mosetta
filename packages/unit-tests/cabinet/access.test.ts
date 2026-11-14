// A person's access from programs as the cabinet's own code answers it (apps/cabinet/tiles/access):
// tokens listed without the token, made and shown once, revoked for good; a CLI sign-in seen and
// allowed by its code — over the registry's port, here in memory.
import { describe, expect, it } from 'vitest';
import { MemoryAccess, newUserCode, sha256Hex } from '../../tenancy/src/tenancy';
import { approveSignIn, makeToken, revokeToken, signInAsked, tokensOf } from '../../../apps/cabinet/tiles/access/accessLogic';

const owner = { id: 'u_octocat', via: 'github', login: 'octocat' };
const other = { id: 'u_mallory', via: 'github', login: 'mallory' };

describe('the cabinet\'s access module', () => {
  it('makes a token shown once, lists it without the token, revokes it for good', async () => {
    const access = new MemoryAccess();
    expect(await tokensOf(access, owner)).toEqual({ tokens: [] });
    const made = await makeToken(access, owner, '  CI of acme  ', 30);
    expect(made.token).toMatch(/^mst_/);
    expect(made.record.label, 'the label trimmed').toBe('CI of acme');
    expect(made.tokens).toEqual([made.record]);
    expect(JSON.stringify(made.record), 'the record carries no token').not.toContain(made.token);
    expect((await access.tokenByHash(await sha256Hex(made.token)))?.id, 'kept as its hash').toBe(made.record.id);
    expect((await makeToken(access, owner, '', undefined)).record.label, 'no label: the default').toBe('Access token');
    expect(await revokeToken(access, other, made.record.id), 'somebody else\'s token is not theirs to revoke').toEqual({ ok: false, code: 'NO_SUCH_TOKEN' });
    const revoked = await revokeToken(access, owner, made.record.id);
    expect(revoked).toMatchObject({ ok: true, revoked: made.record.id });
    expect(revoked.ok && revoked.tokens.map((t) => t.label)).toEqual(['Access token']);
    expect(await revokeToken(access, owner, made.record.id), 'gone already').toEqual({ ok: false, code: 'NO_SUCH_TOKEN' });
  });

  it('a sign-in code: what asks, then allowed as the person — once; a code nobody waits under is gone', async () => {
    const access = new MemoryAccess();
    const code = newUserCode();
    const now = new Date('2026-11-10T10:00:00Z');
    await access.createSignInRequest({ userCode: code, pollHash: 'h', label: 'CLI on studio', expiresAt: '2026-11-10T10:10:00.000Z' });
    expect(await signInAsked(access, code, now)).toMatchObject({ ok: true, userCode: code, label: 'CLI on studio', approved: false });
    expect(await signInAsked(access, 'nonsense', now), 'not a code').toEqual({ ok: false, code: 'SIGN_IN_GONE' });
    expect(await signInAsked(access, newUserCode(), now), 'nobody waits under it').toEqual({ ok: false, code: 'SIGN_IN_GONE' });
    expect(await approveSignIn(access, owner, code, now)).toEqual({ ok: true });
    expect(await signInAsked(access, code, now)).toMatchObject({ ok: true, approved: true });
    expect(await approveSignIn(access, owner, code, now), 'approved once').toEqual({ ok: false, code: 'SIGN_IN_GONE' });
    expect(await access.takeSignInRequest('h', now.toISOString()), 'the CLI gets it as the person').toMatchObject({ status: 'approved', user: { id: 'u_octocat', via: 'github', login: 'octocat' } });
  });
});
