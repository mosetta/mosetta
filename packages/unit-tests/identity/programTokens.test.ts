import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, IdentityAuthorizationCodes, IdentityCodeExchange,
  IdentityOAuthClients, IdentityProgramTokens, IdentitySessionManager, MemoryIdentityCodes, MemoryIdentityOAuthClients, MemoryIdentitySessions } from '../../identity/src/identity';

let keys: AccessKeyRepository;
const policy = new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:test' });

beforeAll(async () => {
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'public-programs' }] }, 'public-programs');
});

describe('public program tokens', () => {
  async function fixture() {
    const sessions = new MemoryIdentitySessions();
    const manager = new IdentitySessionManager(policy, keys, sessions, () => 1000);
    const clients = new IdentityOAuthClients(new MemoryIdentityOAuthClients(), () => 1000);
    const client = await clients.register({ name: 'Client A', redirectUris: ['https://a.test/callback'] });
    const other = await clients.register({ name: 'Client B', redirectUris: ['https://b.test/callback'] });
    const codes = new IdentityAuthorizationCodes(new MemoryIdentityCodes(), () => 1000);
    const exchange = new IdentityCodeExchange(codes, sessions, manager, () => 1000);
    const programs = new IdentityProgramTokens(clients, exchange, sessions, manager);
    const root = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
    const verifier = 'v'.repeat(43);
    async function authorize(mode: 'browser' | 'program' = 'program') {
      const issued = await codes.issue({ mode, clientId: client.id, redirectUri: client.redirectUris[0], challenge: await IdentityAuthorizationCodes.challenge(verifier),
        personId: 'alice', sessionId: root.sessionId, label: client.name,
        ceiling: mode === 'browser' ? null : [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] });
      return { code: issued.code, clientId: client.id, redirectUri: client.redirectUris[0], verifier };
    }
    return { sessions, manager, clients, client, other, codes, exchange, programs, root, authorize,
      verifier: new AccessPassVerifier(policy, keys, () => 1000) };
  }

  it('keeps refreshes bound to their exact client and revokes the family on consumed-token reuse', async () => {
    const f = await fixture();
    const program = await f.programs.exchange(await f.authorize());
    expect((await f.verifier.verify(program.accessToken)).kind).toBe('program');
    expect(await f.sessions.read(program.sessionId)).toMatchObject({ clientId: f.client.id, kind: 'program' });
    await expect(f.programs.refresh(f.other.id, program.refreshToken)).rejects.toMatchObject({ status: 401 });
    expect((await f.sessions.read(program.sessionId))?.revokedAt).toBeNull();
    const next = await f.programs.refresh(f.client.id, program.refreshToken);
    expect(next.sessionId).toBe(program.sessionId);
    expect(next.sessionExpiresAt).toBe(program.sessionExpiresAt);
    expect(await f.sessions.read(next.sessionId)).toMatchObject({ clientId: f.client.id });
    await expect(f.programs.refresh(f.client.id, program.refreshToken)).rejects.toMatchObject({ status: 401 });
    await expect(f.programs.refresh(f.client.id, next.refreshToken)).rejects.toMatchObject({ status: 401 });
  });

  it('never refreshes an interactive browser family through the public program endpoint', async () => {
    const f = await fixture();
    await expect(f.programs.refresh(f.client.id, f.root.refreshToken)).rejects.toMatchObject({ status: 401 });
    expect((await f.manager.refresh(f.root.refreshToken)).sessionId).toBe(f.root.sessionId);
    const browser = await f.authorize('browser');
    await expect(f.programs.exchange(browser)).rejects.toMatchObject({ status: 401 });
    expect((await f.exchange.browser(browser)).sessionId).toBe(f.root.sessionId);
  });

  it('rejects unknown clients and changed redirects without consuming a matching program code', async () => {
    const f = await fixture();
    const code = await f.authorize();
    await expect(f.programs.exchange({ ...code, clientId: 'unregistered' })).rejects.toMatchObject({ status: 401 });
    await expect(f.programs.exchange({ ...code, redirectUri: 'https://untrusted.test/callback' })).rejects.toMatchObject({ status: 401 });
    expect((await f.programs.exchange(code)).sessionId).not.toBe(f.root.sessionId);
  });
});
