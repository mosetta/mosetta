import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, IdentityAuthorizationCodes, IdentityCodeExchange,
  IdentitySessionManager, MemoryIdentityCodes, MemoryIdentitySessions } from '../../identity/src/identity';
import type { IIdentityCodeExchange } from '../../identity/src/identity';

let keys: AccessKeyRepository;
const policy = new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:test' });

beforeAll(async () => {
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'exchange' }] }, 'exchange');
});

describe('browser and public program code exchanges', () => {
  async function fixture(ttl = 3000) {
    let now = 1000;
    const sessions = new MemoryIdentitySessions();
    const manager = new IdentitySessionManager(policy, keys, sessions, () => now, ttl);
    const codes = new IdentityAuthorizationCodes(new MemoryIdentityCodes(), () => now);
    const exchange = new IdentityCodeExchange(codes, sessions, manager, () => now);
    const root = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
    const verifier = 'v'.repeat(43);
    const base = { clientId: 'client', redirectUri: 'https://client.test/callback', personId: 'alice', sessionId: root.sessionId,
      label: 'Connected program', challenge: await IdentityAuthorizationCodes.challenge(verifier) };
    async function code(mode: 'browser' | 'program'): Promise<IIdentityCodeExchange> {
      const issued = await codes.issue({ ...base, mode, ceiling: mode === 'browser' ? null : [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] });
      return { code: issued.code, clientId: base.clientId, redirectUri: base.redirectUri, verifier };
    }
    return { sessions, manager, codes, exchange, root, base, code,
      verifier: new AccessPassVerifier(policy, keys, () => now), advance: (seconds: number) => {
        now += seconds;
      } };
  }

  it('keeps the interactive family and its absolute deadline for a trusted browser host', async () => {
    const f = await fixture();
    const branch = await f.exchange.browser(await f.code('browser'));
    expect(branch.sessionId).toBe(f.root.sessionId);
    expect(branch.sessionExpiresAt).toBe(f.root.sessionExpiresAt);
    expect(branch.refreshToken).not.toBe(f.root.refreshToken);
    expect(await f.verifier.verify(branch.accessToken)).toMatchObject({ kind: 'session', personId: 'alice', sessionId: f.root.sessionId });
    expect((await f.manager.refresh(f.root.refreshToken)).sessionId).toBe(branch.sessionId);
    expect((await f.manager.refresh(branch.refreshToken)).sessionId).toBe(branch.sessionId);
  });

  it('gives a public client a separate program family with exactly the approved ceiling', async () => {
    const f = await fixture();
    const program = await f.exchange.program(await f.code('program'));
    expect(program.sessionId).not.toBe(f.root.sessionId);
    const proof = await f.verifier.verify(program.accessToken);
    expect(proof).toMatchObject({ kind: 'program', personId: 'alice' });
    expect(await f.sessions.grant(proof.grantId!)).toMatchObject({ sessionId: program.sessionId, personId: 'alice',
      ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] });
    await f.sessions.revoke(f.root.sessionId, 'alice', 1000);
    expect((await f.manager.refresh(program.refreshToken)).sessionId).toBe(program.sessionId);
  });

  it('rejects cross-mode exchange and asserted context without consuming a valid code', async () => {
    const f = await fixture();
    const browser = await f.code('browser');
    await expect(f.exchange.program(browser)).rejects.toMatchObject({ status: 401 });
    await expect(f.exchange.browser({ ...browser, personId: 'owner' } as IIdentityCodeExchange)).rejects.toMatchObject({ status: 401 });
    expect((await f.exchange.browser(browser)).sessionId).toBe(f.root.sessionId);
    const program = await f.code('program');
    await expect(f.exchange.browser(program)).rejects.toMatchObject({ status: 401 });
    expect((await f.verifier.verify((await f.exchange.program(program)).accessToken)).kind).toBe('program');
  });

  it('rechecks the parent family after consent and refuses revoked or expired login sessions', async () => {
    const f = await fixture();
    const browser = await f.code('browser');
    const program = await f.code('program');
    await f.sessions.revoke(f.root.sessionId, 'alice', 1000);
    await expect(f.exchange.browser(browser)).rejects.toMatchObject({ status: 401 });
    await expect(f.exchange.program(program)).rejects.toMatchObject({ status: 401 });
    const short = await fixture(10);
    const expiring = await short.code('browser');
    short.advance(10);
    await expect(short.exchange.browser(expiring)).rejects.toMatchObject({ status: 401 });
  });
});
