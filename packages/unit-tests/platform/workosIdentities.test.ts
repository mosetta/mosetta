import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkosUserIdentities } from '../../auth-service/src/auth-service';
import { VerifiedOidcPeople } from '../../auth-service/src/auth-service';
import { IdentitySignIn } from '../../auth-service/src/auth-service';
import type { IIdentitySignInConfig } from '../../auth-service/src/auth-service';
import { SqlIdentityBootstrap } from '../../tenancy/src/identity/sqlBootstrap';
import { SqlRegistry } from '../../tenancy/src/sql';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { d1Like, migrated } from '../tenancy/sqlite';

const issuer = 'https://provider.test';
const verified = { issuer, subject: 'user_Fixture', name: 'renamed', email: 'same@example.test', emailVerified: true };
const github = (id = '101', provider = 'GithubOAuth') => ({ type: 'OAuth', provider, idp_id: id });
afterEach(() => vi.restoreAllMocks());
describe('trusted WorkOS stable identity evidence', () => {
  it('reads the fixed WorkOS endpoint for the exact verified subject and supports both SDK provider spellings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sent: { input: RequestInfo | URL; init?: RequestInit }[] = [];
    const adapter = new WorkosUserIdentities(issuer, 'fixture-key', (input, init) => {
      sent.push({ input, init });
      return Promise.resolve(Response.json([
        github(),
        github('101', 'GitHubOAuth'),
        github('202', 'GitHubOAuth'),
        { type: 'OAuth', provider: 'GoogleOAuth', idp_id: 'unrelated' },
      ]));
    });
    expect(await adapter.read(verified)).toEqual([{ provider: 'github', subject: '101' }, { provider: 'github', subject: '202' }]);
    expect(sent).toHaveLength(1);
    expect(sent[0].input).toBe('https://api.workos.com/user_management/users/user_Fixture/identities');
    expect(sent[0].init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(new Headers(sent[0].init?.headers).get('authorization')).toBe('Bearer fixture-key');
    expect(warn).not.toHaveBeenCalled();
  });
  it('rejects another issuer or a malformed subject before any upstream request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = vi.fn<typeof fetch>();
    const adapter = new WorkosUserIdentities(issuer, 'fixture-key', send);
    for (const change of [{ issuer: issuer + '/' }, { issuer: 'https://another.test' }, { subject: 'user_../other' }, { subject: 'person' }]) {
      await expect(adapter.read({ ...verified, ...change })).rejects.toMatchObject({ code: 'INVALID_SIGN_IN' });
    }
    expect(send).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ['WorkOS identity shape rejected', { issuerMatches: false, subjectIsUserId: true }],
      ['WorkOS identity shape rejected', { issuerMatches: false, subjectIsUserId: true }],
      ['WorkOS identity shape rejected', { issuerMatches: true, subjectIsUserId: false }],
      ['WorkOS identity shape rejected', { issuerMatches: true, subjectIsUserId: false }],
    ]);
  });
  it('requires explicit API configuration and hides provider failures', async () => {
    for (const key of [void 0, '', ' key', 'key\nvalue']) expect(() => new WorkosUserIdentities(issuer, key)).toThrowError();
    for (const read of [
      () => Promise.resolve(new Response(null, { status: 404 })),
      () => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://another.test/' } })),
      () => Promise.resolve(new Response('private provider detail', { status: 500 })),
      () => Promise.reject(new Error('private fixture-key')),
    ]) {
      const error = await new WorkosUserIdentities(issuer, 'fixture-key', read).read(verified).catch((failure) => failure);
      expect(error).toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
      expect((error as Error).message).not.toContain('fixture-key');
    }
  });
  it('rejects malformed response shapes and malformed GitHub IDs instead of treating them as no match', async () => {
    for (const body of [
      { data: [github()] },
      null,
      [null],
      [github('001')],
      [github('1e2')],
      [github('0')],
      [github('1'.repeat(21))],
      [{ ...github(), idp_id: 101 }],
      [{ ...github(), type: 'SSO' }],
    ]) {
      const adapter = new WorkosUserIdentities(issuer, 'fixture-key', () => Promise.resolve(Response.json(body)));
      await expect(adapter.read(verified)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    }
  });
  it('lists and revokes active WorkOS sessions best-effort on sign-out without failing on upstream errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sent: { url: string; method: string; body?: string }[] = [];
    const adapter = new WorkosUserIdentities(issuer, 'fixture-key', (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      sent.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/sessions?limit=50')) {
        return Promise.resolve(Response.json({
          data: [
            { id: 'session_active_1', status: 'active', ended_at: null },
            { id: 'session_revoked_2', status: 'revoked', ended_at: '2026-11-20T00:00:00Z' },
            { id: 'session_active_3', status: 'active' },
          ],
        }));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    await adapter.revokeSessions('user_Fixture');
    expect(sent).toEqual([
      { url: 'https://api.workos.com/user_management/users/user_Fixture/sessions?limit=50', method: 'GET', body: undefined },
      { url: 'https://api.workos.com/user_management/sessions/revoke', method: 'POST', body: JSON.stringify({ session_id: 'session_active_1' }) },
      { url: 'https://api.workos.com/user_management/sessions/revoke', method: 'POST', body: JSON.stringify({ session_id: 'session_active_3' }) },
    ]);
    expect(warn).not.toHaveBeenCalled();

    const failing = new WorkosUserIdentities(issuer, 'fixture-key', () => Promise.reject(new Error('network down')));
    await expect(failing.revokeSessions('user_Fixture')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
describe('bootstrap precedes ordinary signup and interactive session creation', () => {
  const databases: ReturnType<typeof migrated>[] = [];
  afterEach(() => {
    for (const db of databases.splice(0)) db.close();
  });
  async function setup(body: unknown = [github()]) {
    const db = migrated('0024');
    databases.push(db);
    db.exec(REGISTRY_MIGRATIONS.find((step) => step.name === '0024_identity_bootstrap')!.sql);
    db.exec('INSERT INTO users (id, via, login, created_at) VALUES (\'u_legacy\', \'github\', \'old\', \'2026-01-01\')');
    const sql = d1Like(db);
    const bootstrap = new SqlIdentityBootstrap(sql);
    await bootstrap.seed([{ issuer, provider: 'github', subject: '101', personId: 'u_legacy' }]);
    const registry = new SqlRegistry(sql);
    const adapter = new WorkosUserIdentities(issuer, 'fixture-key', () => Promise.resolve(Response.json(body)));
    return { db, bootstrap, registry, adapter, people: new VerifiedOidcPeople(adapter, bootstrap, registry) };
  }
  it('retains the old person even if all display fields changed', async () => {
    const f = await setup();
    expect((await f.people.signIn(verified)).id).toBe('u_legacy');
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
    expect(f.db.prepare('SELECT user_id FROM identities WHERE issuer = ? AND subject = ?').get(issuer, verified.subject)).toEqual({ user_id: 'u_legacy' });
  });
  it('creates an unrelated new person without matching display fields to the old one', async () => {
    const f = await setup([github('999')]);
    expect((await f.people.signIn({ ...verified, name: 'old' })).id).not.toBe('u_legacy');
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 2 });
    expect(f.db.prepare('SELECT bound_subject FROM identity_bootstrap').get()).toEqual({ bound_subject: null });
  });
  it('never calls ordinary signup after an evidence failure', async () => {
    const f = await setup();
    const signIn = vi.spyOn(f.registry, 'signIn');
    const failed = new VerifiedOidcPeople(new WorkosUserIdentities(issuer, 'fixture-key', () => Promise.reject(new Error('unavailable'))), f.bootstrap, f.registry);
    await expect(failed.signIn(verified)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(signIn).not.toHaveBeenCalled();
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
  });
  it('does not silently merge an ordinary account previously created for the verified subject', async () => {
    const f = await setup();
    const separate = await f.registry.signIn({ issuer: verified.issuer, subject: verified.subject, login: 'separate' });
    expect(separate.id).not.toBe('u_legacy');
    await expect(f.people.signIn(verified)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 2 });
    expect(f.db.prepare('SELECT bound_subject FROM identity_bootstrap').get()).toEqual({ bound_subject: null });
  });
  it('binds the old person before the actual callback attempts to open a session', async () => {
    const f = await setup();
    const open = vi.fn(() => {
      expect(f.db.prepare('SELECT user_id FROM identities WHERE issuer = ? AND subject = ?').get(issuer, verified.subject)).toEqual({ user_id: 'u_legacy' });
      return Promise.reject(new Error('fixture stops before token issuance'));
    });
    const config = {
      origin: 'https://auth.test',
      home: 'https://cabinet.test/',
      people: f.people,
      provider: { finish: () => Promise.resolve({ identity: verified, returnTo: '/' }) },
      runtime: { manager: { open } },
    } as unknown as IIdentitySignInConfig;
    const response = await new IdentitySignIn(config).handle(new Request('https://auth.test/callback/oidc?state=' + 'A'.repeat(43)));
    expect(response?.status).toBe(503);
    expect(open).toHaveBeenCalledWith({ personId: 'u_legacy', kind: 'session', label: 'Browser' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
  });
  it('returns a safe callback failure without issuing a session when provider evidence fails', async () => {
    const f = await setup([github('invalid')]);
    const open = vi.fn();
    const config = {
      origin: 'https://auth.test',
      home: 'https://cabinet.test/',
      people: f.people,
      provider: { finish: () => Promise.resolve({ identity: verified, returnTo: '/' }) },
      runtime: { manager: { open } },
    } as unknown as IIdentitySignInConfig;
    const response = await new IdentitySignIn(config).handle(new Request('https://auth.test/callback/oidc?state=' + 'A'.repeat(43)));
    expect(response?.status).toBe(503);
    expect(open).not.toHaveBeenCalled();
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
    expect(await response?.text()).not.toContain('fixture-key');
  });
});
