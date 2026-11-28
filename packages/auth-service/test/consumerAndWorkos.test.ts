import { IdentityError } from '@mosetta/identity';
import type { SqlProjectInvitations } from '@mosetta/tenancy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AuthHttpClient,
  InvitationCommands,
  MemoryBrowserSessionSlotStorage,
  WorkosUserIdentities,
  apiIdentityDiscovery,
  hostResourceMetadata,
  identityConsumerConfigOf,
  resolveAuthorityBinding,
} from '../src/auth-service';

afterEach(() => vi.restoreAllMocks());

describe('WorkosUserIdentities validation, parsing, and best-effort revocation', () => {
  it('rejects invalid issuer URLs and malformed API keys with INVALID_CONFIG', () => {
    expect(() => new WorkosUserIdentities('http://insecure.example', 'sk_test_123')).toThrow(IdentityError);
    expect(() => new WorkosUserIdentities('https://workos.example/path', 'sk_test_123')).toThrow(IdentityError);
    expect(() => new WorkosUserIdentities('not-a-url', 'sk_test_123')).toThrow(IdentityError);
    expect(() => new WorkosUserIdentities('https://workos.example', undefined)).toThrow(IdentityError);
    expect(() => new WorkosUserIdentities('https://workos.example', 'sk_bad key')).toThrow(IdentityError);
  });

  it('reads and deduplicates verified GitHub OAuth identities and rejects malformed responses', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { provider: 'GitHubOAuth', type: 'OAuth', idp_id: '12345' },
        { provider: 'GithubOAuth', type: 'OAuth', idp_id: '12345' },
        { provider: 'GoogleOAuth', type: 'OAuth', idp_id: '99999' },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response('Server Error', { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ provider: 'GitHubOAuth', type: 'OAuth', idp_id: 'not-numeric' }]), { status: 200 }));

    const workos = new WorkosUserIdentities('https://workos.example', 'sk_test_123', fetchMock);
    const refs = await workos.read({ issuer: 'https://workos.example', subject: 'user_01ABC', emailVerified: true });
    expect(refs).toEqual([{ provider: 'github', subject: '12345' }]);

    await expect(workos.read({ issuer: 'https://wrong.example', subject: 'user_01ABC', emailVerified: true }))
      .rejects.toMatchObject({ code: 'INVALID_SIGN_IN', status: 401 });
    await expect(workos.read({ issuer: 'https://workos.example', subject: 'bad-subject', emailVerified: true }))
      .rejects.toMatchObject({ code: 'INVALID_SIGN_IN', status: 401 });
    await expect(workos.read({ issuer: 'https://workos.example', subject: 'user_01ABC', emailVerified: true }))
      .rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    await expect(workos.read({ issuer: 'https://workos.example', subject: 'user_01ABC', emailVerified: true }))
      .rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
  });

  it('revokes only active sessions and swallows upstream network errors safely', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const calls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url.includes('/sessions?limit=50')) {
        return Promise.resolve(new Response(JSON.stringify({
          data: [
            { id: 'sess_active_1', status: 'active', ended_at: null },
            { id: 'sess_ended', status: 'revoked', ended_at: '2026-01-01T00:00:00Z' },
          ],
        }), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    const workos = new WorkosUserIdentities('https://workos.example', 'sk_test_123', fetchMock);
    await workos.revokeSessions('user_01ABC');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('/sessions/revoke');

    const failingFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('network down'));
    const failingWorkos = new WorkosUserIdentities('https://workos.example', 'sk_test_123', failingFetch);
    await expect(failingWorkos.revokeSessions('user_01ABC')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});

describe('AuthHttpClient, consumer bindings, discovery, and invitation commands', () => {
  it('maps transport failures, non-JSON replies, and malformed browser responses to IDENTITY_UNAVAILABLE', async () => {
    const netFail = new AuthHttpClient({
      baseUrl: 'https://auth.example',
      secret: 'secret-1234567890',
      fetch: () => Promise.reject(new Error('ECONNREFUSED')),
    });
    expect(await netFail.publicKeys()).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });

    const badJson = new AuthHttpClient({
      baseUrl: 'https://auth.example',
      secret: 'secret-1234567890',
      fetch: () => Promise.resolve(new Response('not-json', { status: 200 })),
    });
    expect(await badJson.profile('tok')).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });

    const malformedBrowser = new AuthHttpClient({
      baseUrl: 'https://auth.example',
      secret: 'secret-1234567890',
      fetch: () => Promise.resolve(Response.json({ unexpected: true }, { status: 200 })),
    });
    expect(await malformedBrowser.browserAccess('https://site.example', 'c'.repeat(43))).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
    expect(await malformedBrowser.revokeBrowser('https://site.example', 'c'.repeat(43))).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
  });

  it('validates consumer config, discovery metadata endpoints, and invitation commands', async () => {
    expect(() => resolveAuthorityBinding(undefined, 'https://auth.test', 'sec')).toThrow(IdentityError);
    expect(() => resolveAuthorityBinding(() => Promise.resolve(new Response()), 'https://auth.test', undefined)).toThrow(IdentityError);
    expect(() => identityConsumerConfigOf({ IDENTITY_ISSUER: 'https://auth.test', IDENTITY_AUDIENCE: 'aud' })).toThrow(IdentityError);
    expect(() => identityConsumerConfigOf({
      IDENTITY_ISSUER: 'https://auth.test',
      IDENTITY_AUDIENCE: 'aud',
      IDENTITY_INTERNAL_SECRET: 'secret-1234567890',
      IDENTITY_AUTHORITY: () => Promise.resolve(new Response()),
      AUTHORIZATION_TTL_MS: 'not-a-number',
    })).toThrow(IdentityError);

    expect(hostResourceMetadata(new Request('https://site.test/other'), 'https://auth.test')).toBeNull();
    expect(hostResourceMetadata(new Request('https://site.test/.well-known/oauth-protected-resource', { method: 'POST' }), 'https://auth.test')?.status).toBe(405);
    expect(hostResourceMetadata(new Request('https://site.test/.well-known/oauth-protected-resource'), null)?.status).toBe(500);
    expect(apiIdentityDiscovery(new Request('https://api.test/.well-known/oauth-protected-resource/mcp'), 'https://auth.test')?.status).toBe(200);
    expect(apiIdentityDiscovery(new Request('https://api.test/.well-known/oauth-protected-resource'), null)?.status).toBe(500);

    const mockInvitations = {
      list: vi.fn(() => Promise.resolve([])),
      create: vi.fn(() => Promise.resolve({ id: 'inv-1', expiresAtMs: 9999, secret: 'sec-1' })),
      revoke: vi.fn(() => Promise.resolve()),
    } as unknown as SqlProjectInvitations;

    expect(await InvitationCommands.execute({ invitations: mockInvitations, projectId: 'p1', input: { do: 'list' }, origin: 'https://auth.test' })).toEqual([]);
    expect(await InvitationCommands.execute({ invitations: mockInvitations, projectId: 'p1', input: { do: 'create', revision: 1, roleIds: ['r1'] }, origin: 'https://auth.test' }))
      .toEqual({ id: 'inv-1', expiresAtMs: 9999, url: 'https://auth.test/invite?secret=sec-1' });
    expect(await InvitationCommands.execute({ invitations: mockInvitations, projectId: 'p1', input: { do: 'revoke', revision: 1, id: 'inv-1' }, origin: 'https://auth.test' }))
      .toEqual({ revoked: true });
    await expect(InvitationCommands.execute({ invitations: mockInvitations, projectId: 'p1', input: { do: 'unknown' }, origin: 'https://auth.test' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('enforces CAS guards in MemoryBrowserSessionSlotStorage', async () => {
    const slot = new MemoryBrowserSessionSlotStorage('slot-1');
    const row = {
      access: 'a',
      refresh: 'r'.repeat(43),
      person_id: 'p1',
      session_id: 's1',
      access_expires: 100,
      session_expires: 200,
      status: 'ready' as const,
      revision: 1,
      claim_token: null,
      claim_expires_at: null,
    };
    expect(await slot.insertSessionIfEmpty(row)).toBe(true);
    expect(await slot.insertSessionIfEmpty(row)).toBe(false);
    expect(await slot.claimSessionRefresh(999, 'claim-1', 5000)).toBeNull();
    expect(await slot.claimSessionRefresh(1, 'claim-1', 5000)).toMatchObject({ status: 'uncertain', claim_token: 'claim-1' });
    expect(await slot.expireSessionClaim('claim-1', 4999)).toBe(false);
    expect(await slot.expireSessionClaim('claim-1', 5000)).toBe(true);
    expect(await slot.commitSessionRefresh('claim-1', { ...row, revision: 2 })).toBe(false);
    await slot.deleteSessionAndLogin();
    expect(await slot.readSession()).toBeNull();
  });
});
