import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IdentityAuthorizationCodes,
  IdentityAuthorizationRequests, IdentityAuthorizationService, IdentityCodeExchange, IdentityError, IdentityOAuthClients, IdentitySessionManager,
  MemoryIdentityAuthorizationRequests, MemoryIdentityCodes, MemoryIdentityOAuthClients, MemoryIdentitySessions } from '../../identity/src/identity';
import type { IIdentityConsentTemplate } from '../../identity/src/identity';
import type { IProjectAllowance } from '../../identity/src/authorization';

let keys: AccessKeyRepository;
const policy = new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:test' });

afterEach(() => vi.restoreAllMocks());

beforeAll(async () => {
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'consent' }] }, 'consent');
});

describe('authorization consent from actual interactive credentials', () => {
  async function fixture() {
    const now = () => 1000;
    const sessions = new MemoryIdentitySessions();
    const manager = new IdentitySessionManager(policy, keys, sessions, now);
    const verifier = new AccessPassVerifier(policy, keys, now);
    const root = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
    const requests = new IdentityAuthorizationRequests(new MemoryIdentityAuthorizationRequests(), now);
    const codes = new IdentityAuthorizationCodes(new MemoryIdentityCodes(), now);
    const exchange = new IdentityCodeExchange(codes, sessions, manager, now);
    const clients = new IdentityOAuthClients(new MemoryIdentityOAuthClients(), now);
    const client = await clients.register({ name: 'Connected program', redirectUris: ['https://client.test/callback?keep=yes'] });
    const pkce = 'v'.repeat(43);
    const input = { clientId: client.id, redirectUri: client.redirectUris[0], state: 'opaque-state', challenge: await IdentityAuthorizationCodes.challenge(pkce) };
    const may: IProjectAllowance[] = [{ projectId: 'project', permission: '*', scopeId: '*' }];
    const templates: IIdentityConsentTemplate[] = [{ id: 'project:reader', name: 'Reader', projectId: 'project', projectName: 'Project',
      may: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] }];
    const fresh: boolean[] = [];
    const allowedBrowsers = new Set(['https://site.test:project']);
    let proposals = 0;
    const current = new CurrentProjectAccess(sessions, sessions, { read: (_personId, projectId, bypass) => {
      fresh.push(bypass);
      return Promise.resolve({ projectId, accessRevision: 1, scopeIds: ['common', 'blog'], may: [...may],
        operations: [{ name: 'content.read', target: 'resource' }], checkedAtMs: 1_000_000, expiresAtMs: 1_010_000 });
    } }, () => 1_000_000);
    const service = new IdentityAuthorizationService(verifier, new CurrentIdentity(sessions, sessions, () => 1_000_000), requests,
      clients, codes, current, { templates: () => {
        proposals += 1; return Promise.resolve(templates);
      },
      browser: (origin, projectId) => Promise.resolve(allowedBrowsers.has(origin + ':' + projectId)) });
    async function prepared() {
      const request = await service.programRequest(input);
      await service.view(request.nonce, root.accessToken);
      return request;
    }
    return { service, sessions, manager, verifier, requests, exchange, codes, clients, client, root, input, pkce, may,
      templates, current, fresh, allowedBrowsers, prepared, proposals: () => proposals };
  }

  it('issues only the saved selected ceiling, preserves callback state and rechecks current access freshly', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = await fixture();
    const request = await f.prepared();
    f.templates.push({ ...f.templates[0], id: 'project:publisher', may: [{ projectId: 'project', permission: 'content.publish', scopeId: 'blog' }] });
    expect((await f.service.view(request.nonce, f.root.accessToken)).view?.templates).toHaveLength(1);
    expect(f.proposals()).toBe(1);
    const url = new URL(await f.service.approve(request.nonce, f.root.accessToken, ['project:reader']));
    expect(url.origin).toBe('https://client.test');
    expect(url.searchParams.get('keep')).toBe('yes');
    expect(url.searchParams.get('state')).toBe('opaque-state');
    const tokens = await f.exchange.program({ code: url.searchParams.get('code')!, clientId: f.client.id,
      redirectUri: f.input.redirectUri, verifier: f.pkce });
    const proof = await f.verifier.verify(tokens.accessToken);
    expect(proof.kind).toBe('program');
    expect(await f.sessions.grant(proof.grantId!)).toMatchObject({ ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] });
    expect(f.fresh).toEqual([true]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('rejects tampered or repeated selections and never accepts posted grants or browser mode', async () => {
    const f = await fixture();
    for (const extra of [{ mode: 'browser' }, { may: f.may }, { browserProjectId: 'project' }])
      await expect(f.service.programRequest({ ...f.input, ...extra })).rejects.toMatchObject({ status: 400 });
    const request = await f.prepared();
    for (const selected of [[], ['project:owner'], ['project:reader', 'project:reader']])
      await expect(f.service.approve(request.nonce, f.root.accessToken, selected)).rejects.toMatchObject({ status: 400 });
    expect(new URL(await f.service.approve(request.nonce, f.root.accessToken, ['project:reader'])).searchParams.has('code')).toBe(true);
  });

  it('refuses a role revoked after display rather than issuing the earlier proposal', async () => {
    const f = await fixture();
    const request = await f.prepared();
    f.may.length = 0;
    await expect(f.service.approve(request.nonce, f.root.accessToken, ['project:reader'])).rejects.toMatchObject({ status: 403 });
    expect(f.fresh).toEqual([true]);
    expect(new URL(await f.service.deny(request.nonce, f.root.accessToken)).searchParams.get('error')).toBe('access_denied');
  });

  it('cannot approve without viewing, with a different family or with a revoked session', async () => {
    const f = await fixture();
    const request = await f.service.programRequest(f.input);
    await expect(f.service.approve(request.nonce, f.root.accessToken, ['project:reader'])).rejects.toMatchObject({ status: 401 });
    await f.service.view(request.nonce, f.root.accessToken);
    const other = await f.manager.open({ personId: 'alice', kind: 'session', label: 'Other browser' });
    await expect(f.service.view(request.nonce, other.accessToken)).rejects.toMatchObject({ status: 401 });
    await expect(f.service.approve(request.nonce, other.accessToken, ['project:reader'])).rejects.toMatchObject({ status: 401 });
    await f.sessions.revoke(f.root.sessionId, 'alice', 1000);
    await expect(f.service.approve(request.nonce, f.root.accessToken, ['project:reader'])).rejects.toMatchObject({ status: 401 });
  });

  it('verifies the signed token and refuses a program representing the same person', async () => {
    const f = await fixture();
    const request = await f.service.programRequest(f.input);
    const program = await f.manager.open({ personId: 'alice', kind: 'program', label: 'Program',
      grant: { id: 'grant', ceiling: f.templates[0].may } });
    for (const token of [program.accessToken, f.root.accessToken + 'tampered', JSON.stringify({ personId: 'alice', kind: 'session' })])
      await expect(f.service.view(request.nonce, token)).rejects.toMatchObject({ status: 401 });
    expect(f.proposals()).toBe(0);
  });

  it('requires a registered client and an exact registered redirect before storing a request', async () => {
    const f = await fixture();
    for (const input of [{ ...f.input, clientId: 'missing' }, { ...f.input, redirectUri: f.input.redirectUri + '&extra=yes' },
      { ...f.input, challenge: 'plain' }]) await expect(f.service.programRequest(input)).rejects.toMatchObject({ status: 400 });
  });

  it('permits just one concurrent approval or denial and makes denial one-use', async () => {
    const f = await fixture();
    const request = await f.prepared();
    const outcomes = await Promise.allSettled([
      f.service.approve(request.nonce, f.root.accessToken, ['project:reader']), f.service.deny(request.nonce, f.root.accessToken),
    ]);
    expect(outcomes.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
    await expect(f.service.approve(request.nonce, f.root.accessToken, ['project:reader'])).rejects.toMatchObject({ status: 400 });
  });

  it('allows private browser requests only for a trusted exact project origin and rechecks it on approval', async () => {
    const f = await fixture();
    const input = { origin: 'https://site.test', projectId: 'project', challenge: f.input.challenge, state: f.input.state };
    for (const bad of [{ ...input, origin: 'https://evil.test' }, { ...input, projectId: 'other' }, { ...input, origin: 'https://site.test/path' },
      { ...input, origin: 'not-a-url' }]) await expect(f.service.browserRequest(bad)).rejects.toMatchObject({ status: 400 });
    const request = await f.service.browserRequest(input);
    await f.service.view(request.nonce, f.root.accessToken);
    expect(f.proposals()).toBe(0);
    await expect(f.service.approve(request.nonce, f.root.accessToken, ['project:reader'])).rejects.toMatchObject({ status: 400 });
    f.allowedBrowsers.clear();
    await expect(f.service.approve(request.nonce, f.root.accessToken, [])).rejects.toMatchObject({ status: 403 });
    f.allowedBrowsers.add('https://site.test:project');
    const callback = new URL(await f.service.approve(request.nonce, f.root.accessToken, []));
    expect(callback.origin + callback.pathname).toBe('https://site.test/__mosetta__/identity/callback');
    const tokens = await f.exchange.browser({ code: callback.searchParams.get('code')!, clientId: 'browser:https://site.test',
      redirectUri: 'https://site.test/__mosetta__/identity/callback', verifier: f.pkce });
    expect(tokens.sessionId).toBe(f.root.sessionId);
  });

  it('logs only safe ordinal and timings for a fresh current failure, preserves its object and does not consume consent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const f = await fixture();
    f.templates.push({ id: 'private-second-role', name: 'Second', projectId: 'private-second-project', projectName: 'Private second',
      may: [{ projectId: 'private-second-project', permission: 'content.read', scopeId: 'common' }] });
    const request = await f.prepared();
    const failure = new IdentityError('IDENTITY_UNAVAILABLE');
    Object.assign(failure, { detail: 'private-provider-failure', token: f.root.accessToken, nonce: request.nonce });
    const read = f.current.read.bind(f.current);
    vi.spyOn(f.current, 'read').mockImplementation((proof, projectId, options) => {
      if (projectId === 'private-second-project') {
        clock.mockReturnValue(1042);
        return Promise.reject(failure);
      }
      return read(proof, projectId, options);
    });
    const take = vi.spyOn(f.requests, 'take');
    const issue = vi.spyOn(f.codes, 'issue');
    await expect(f.service.approve(request.nonce, f.root.accessToken, ['project:reader', 'private-second-role'])).rejects.toBe(failure);
    expect(warn.mock.calls).toEqual([
      ['Consent current access rejected', { ordinal: 2, elapsedMs: 42, code: 'IDENTITY_UNAVAILABLE' }],
      ['Consent approval rejected', { phase: 'ceiling', elapsedMs: 42, code: 'IDENTITY_UNAVAILABLE' }],
    ]);
    const logged = JSON.stringify(warn.mock.calls);
    for (const value of [request.nonce, f.root.accessToken, 'private-provider-failure', 'private-second-project', 'private-second-role', f.client.id]) expect(logged).not.toContain(value);
    expect(f.current.read).toHaveBeenNthCalledWith(2, expect.anything(), 'private-second-project', { fresh: true });
    expect(take).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    expect((await f.requests.read(request.nonce)).view).not.toBeNull();
  });

  it.each(['proof', 'issue'])('preserves the original %s error and logs no untrusted detail', async phase => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Date, 'now').mockReturnValue(2000);
    const f = await fixture();
    const request = await f.prepared();
    const failure = phase === 'proof' ? new IdentityError('INVALID_PASS') : new Error('private-issuer-token-detail');
    if (phase === 'proof') vi.spyOn(f.verifier, 'verify').mockRejectedValueOnce(failure);
    else vi.spyOn(f.codes, 'issue').mockRejectedValueOnce(failure);
    await expect(f.service.approve(request.nonce, f.root.accessToken, ['project:reader'])).rejects.toBe(failure);
    expect(warn.mock.calls).toEqual([['Consent approval rejected', { phase, elapsedMs: 0,
      code: phase === 'proof' ? 'INVALID_PASS' : 'IDENTITY_UNAVAILABLE' }]]);
    const logged = JSON.stringify(warn.mock.calls);
    for (const value of [request.nonce, f.root.accessToken, 'private-issuer-token-detail', f.client.id]) expect(logged).not.toContain(value);
  });
});
