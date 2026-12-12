import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityError, STATIC_PROGRAM_MAX_TTL_SECONDS } from '@mosetta/identity';
import type {
  IIdentityAccountFamily,
  IIdentityAuthorizationRequest,
  IIdentityConsentTemplate,
  IdentityAccountManager,
  IdentityAuthorizationService,
} from '@mosetta/identity';
import type { IProjectAuthorizationBinding } from '@mosetta/host-platform';
import type { ISqlDatabase, SqlProjectInvitations } from '@mosetta/tenancy';
import { MemoryBrowserSessionStore } from '../src/auth-service';
import { IdentityAccountHttp } from '../src/http/accountHttp';
import { AccountViews } from '../src/http/accountViews';
import { IdentityAuthorizeHttp } from '../src/http/authorizeHttp';
import {
  IdentityConfigBuilder,
  identityAddressListOf,
  identityBrowserConfigOf,
  identityConfigOf,
  identityInvitationTtlOf,
  projectAuthorizationOf,
  identityInternalSecretOf,
} from '../src/http/identityConfig';
import type { IPortableIdentityEnv } from '../src/http/identityConfig';
import { IdentityInvitationHttp } from '../src/http/invitationHttp';
import type { IIdentityRuntime } from '../src/http/runtime';
import { encodeAllowanceValue } from '../src/ui/consentPicker';
import { PROGRAM_KEY_PRESETS } from '../src/ui/keyPresets';

const ORIGIN = 'https://auth.example.test';
const HOME = 'https://cabinet.example.test/';
const NONCE = 'N'.repeat(43);
const INVITE_SECRET = 'S'.repeat(43);

afterEach(() => vi.restoreAllMocks());

function formRequest(
  url: string,
  fields: Record<string, string>,
  options: { origin?: string | null; cookie?: string; authorization?: string } = {},
): Request {
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  if (options.origin !== null) headers.set('origin', options.origin ?? ORIGIN);
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.authorization) headers.set('authorization', options.authorization);
  return new Request(url, {
    method: 'POST',
    headers,
    body: new URLSearchParams(fields).toString(),
  });
}

function sampleTemplates(): IIdentityConsentTemplate[] {
  return [
    {
      id: 'tpl-editor',
      name: 'Editor',
      projectId: 'proj-alpha',
      projectName: 'Alpha Site',
      may: [
        { projectId: 'proj-alpha', permission: 'content.read', scopeId: 'common' },
        { projectId: 'proj-alpha', permission: 'content.edit', scopeId: 'common' },
      ],
    },
    {
      id: 'tpl-release',
      name: 'Releaser',
      projectId: 'proj-alpha',
      projectName: 'Alpha Site',
      may: [
        { projectId: 'proj-alpha', permission: 'code.release', scopeId: 'common' },
      ],
    },
  ];
}

function sampleFamily(overrides: Partial<IIdentityAccountFamily> = {}): IIdentityAccountFamily {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: 'fam-1',
    kind: 'program',
    label: 'CI/CD (shop)',
    clientId: 'client-cli',
    createdAt: now - 120,
    expiresAt: now + 3600,
    revokedAt: null,
    lastVerifiedAtMs: (now - 30) * 1000,
    ceiling: [
      { projectId: 'proj-alpha', permission: 'content.read', scopeId: 'common' },
    ],
    ...overrides,
  };
}

async function generateSigningKeysJson(kid = 'k-test'): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.privateKey)), kid };
  return JSON.stringify({ keys: [jwk] });
}

describe('identityConfig helpers', () => {
  it('reads address list, internal secret, and invitation TTL with validation', () => {
    expect(identityAddressListOf({ ALLOWED_IPS: '10.0.0.1/32' })).toBe('10.0.0.1/32');
    expect(identityAddressListOf({})).toBeUndefined();
    expect(identityInternalSecretOf({ IDENTITY_INTERNAL_SECRET: 'sec' })).toBe('sec');

    expect(identityInvitationTtlOf({})).toBe(604_800_000);
    expect(identityInvitationTtlOf({ INVITATION_TTL_SECONDS: '3600' })).toBe(3_600_000);
    expect(() => identityInvitationTtlOf({ INVITATION_TTL_SECONDS: '0' })).toThrow(IdentityError);
    expect(() => identityInvitationTtlOf({ INVITATION_TTL_SECONDS: '-10' })).toThrow(IdentityError);
    expect(() => identityInvitationTtlOf({ INVITATION_TTL_SECONDS: '12.5' })).toThrow(IdentityError);
    expect(() => identityInvitationTtlOf({ INVITATION_TTL_SECONDS: '999999999999999' })).toThrow(IdentityError);
  });

  it('resolves direct or HTTP-backed projectAuthorization bindings and rejects invalid config', () => {
    expect(() => projectAuthorizationOf({})).toThrow(IdentityError);

    const directBinding = {
      snapshot: vi.fn(),
      consentTemplates: vi.fn(),
      browserOrigin: vi.fn(),
    } as unknown as IProjectAuthorizationBinding;
    expect(projectAuthorizationOf({ PROJECT_AUTHORIZATION: directBinding })).toBe(directBinding);

    const httpFetcher = { fetch: vi.fn() };
    expect(() => projectAuthorizationOf({ PROJECT_AUTHORIZATION: httpFetcher })).toThrow(IdentityError);

    const resolvedDefault = projectAuthorizationOf({
      PROJECT_AUTHORIZATION: httpFetcher,
      IDENTITY_INTERNAL_SECRET: 'secret-1',
    });
    expect(typeof resolvedDefault.snapshot).toBe('function');

    const resolvedCustom = projectAuthorizationOf({
      PROJECT_AUTHORIZATION: httpFetcher,
      PROJECT_AUTHORIZATION_ORIGIN: 'https://custom-platform.internal',
      IDENTITY_INTERNAL_SECRET: 'secret-1',
    });
    expect(typeof resolvedCustom.snapshot).toBe('function');

    expect(() => projectAuthorizationOf({ PROJECT_AUTHORIZATION: {} as never })).toThrow(IdentityError);
  });

  it('parses portable identity config, caches shared key material per env object, and builds browser & sign-in configs', async () => {
    const keysJson = await generateSigningKeysJson('k1');
    const directBinding = {
      snapshot: vi.fn(),
      consentTemplates: vi.fn(),
      browserOrigin: vi.fn(),
    } as unknown as IProjectAuthorizationBinding;
    const db1 = { prepare: vi.fn() } as unknown as ISqlDatabase;
    const db2 = { prepare: vi.fn() } as unknown as ISqlDatabase;
    const env: IPortableIdentityEnv = {
      IDENTITY_SIGNING_KEYS: keysJson,
      IDENTITY_ACTIVE_KID: 'k1',
      IDENTITY_ISSUER: ORIGIN + '/',
      IDENTITY_AUDIENCE: 'mosetta:test',
      AUTHORIZATION_TTL_MS: '5000',
      PROJECT_AUTHORIZATION: directBinding,
      OIDC_ISSUER: 'https://oidc.example.test',
      OIDC_CLIENT_ID: 'cid',
      OIDC_CLIENT_SECRET: 'csec',
      CABINET_ORIGIN: HOME,
    };

    expect(() => identityConfigOf(env, null)).toThrow(IdentityError);
    expect(() => identityConfigOf({ ...env, AUTHORIZATION_TTL_MS: 'abc' }, db1)).toThrow(IdentityError);
    expect(() => identityConfigOf({ ...env, IDENTITY_SIGNING_KEYS: '{bad-json' }, db1)).toThrow(IdentityError);
    expect(() => identityConfigOf({ ...env, IDENTITY_ISSUER: undefined }, db1)).toThrow(IdentityError);

    const cfg1 = identityConfigOf(env, db1);
    const cfg2 = identityConfigOf(env, db2);
    expect(cfg1.ttlMs).toBe(5000);
    expect(cfg1.keys).toBe(cfg2.keys);
    expect(cfg1.policy).toBe(cfg2.policy);
    expect(cfg1.db).toBe(db1);
    expect(cfg2.db).toBe(db2);

    const defaultTtlCfg = identityConfigOf({ ...env, AUTHORIZATION_TTL_MS: undefined }, db1);
    expect(defaultTtlCfg.ttlMs).toBe(10_000);

    const sessions = new MemoryBrowserSessionStore();
    expect(() => identityBrowserConfigOf(env, db1, undefined)).toThrow(IdentityError);
    const browserCfg = identityBrowserConfigOf(env, db1, sessions);
    expect(browserCfg.origin).toBe(ORIGIN);
    expect(browserCfg.sessions).toBe(sessions);

    const fakeRuntime = { manager: {}, authorizations: {}, account: {} } as unknown as IIdentityRuntime;
    expect(() => IdentityConfigBuilder.signIn({ env, db: db1, sessions: undefined, runtime: fakeRuntime })).toThrow(IdentityError);
    expect(() => IdentityConfigBuilder.signIn({
      env: { ...env, OIDC_CLIENT_SECRET: undefined },
      db: db1,
      sessions,
      runtime: fakeRuntime,
    })).toThrow(IdentityError);

    const signInCfg = IdentityConfigBuilder.signIn({ env, db: db1, sessions, runtime: fakeRuntime });
    expect(signInCfg.origin).toBe(ORIGIN);
    expect(signInCfg.home).toBe(HOME);
    expect(signInCfg.sessions).toBe(sessions);
  });
});

describe('IdentityAuthorizeHttp', () => {
  function makeAuthorizeFixture() {
    const signIn = { access: vi.fn<() => Promise<string | null>>(() => Promise.resolve('access-token')) };
    const authorization = {
      programRequest: vi.fn(() => Promise.resolve({ nonce: NONCE })),
      view: vi.fn<() => Promise<IIdentityAuthorizationRequest>>(() => Promise.resolve({
        mode: 'program',
        label: 'My CLI',
        redirectUri: ORIGIN + '/account/program/callback',
        view: { templates: sampleTemplates() },
      } as unknown as IIdentityAuthorizationRequest)),
      confirmation: vi.fn<() => Promise<IIdentityAuthorizationRequest>>(() => Promise.resolve({
        mode: 'program',
        label: 'My CLI',
        redirectUri: ORIGIN + '/account/program/callback',
        view: { templates: sampleTemplates() },
      } as unknown as IIdentityAuthorizationRequest)),
      approve: vi.fn(() => Promise.resolve(ORIGIN + '/account/program/callback?code=c1&state=s1')),
      deny: vi.fn(() => Promise.resolve(ORIGIN + '/account/program/callback?error=access_denied&state=s1')),
    };
    const http = new IdentityAuthorizeHttp(
      ORIGIN,
      signIn,
      authorization as unknown as IdentityAuthorizationService,
    );
    return { http, signIn, authorization };
  }

  it('validates constructor origin and dispatches path, origin, and method guards', async () => {
    const f = makeAuthorizeFixture();
    expect(() => new IdentityAuthorizeHttp(
      ORIGIN + '/sub',
      f.signIn,
      f.authorization as unknown as IdentityAuthorizationService,
    )).toThrow(IdentityError);

    expect(await f.http.handle(new Request(ORIGIN + '/other'))).toBeNull();
    expect((await f.http.handle(new Request('https://evil.test/authorize')))?.status).toBe(404);
    const badMethod = await f.http.handle(new Request(ORIGIN + '/authorize', { method: 'DELETE' }));
    expect(badMethod?.status).toBe(405);
    expect(badMethod?.headers.get('allow')).toBe('GET, POST');
  });

  it('handles GET /authorize begin flow with PKCE parameter validation and optional resource', async () => {
    const f = makeAuthorizeFixture();
    const valid = new URLSearchParams({
      client_id: 'cli',
      redirect_uri: 'http://127.0.0.1:4321/cb',
      response_type: 'code',
      code_challenge: 'challenge-123',
      code_challenge_method: 'S256',
      state: 'st-1',
      resource: 'https://api.example.test',
    });
    const res = await f.http.handle(new Request(`${ORIGIN}/authorize?${valid.toString()}`));
    expect(res?.status).toBe(302);
    expect(res?.headers.get('location')).toBe(`${ORIGIN}/authorize?request=${NONCE}`);
    expect(f.authorization.programRequest).toHaveBeenCalledWith({
      clientId: 'cli',
      redirectUri: 'http://127.0.0.1:4321/cb',
      challenge: 'challenge-123',
      state: 'st-1',
      resource: 'https://api.example.test',
    });

    // Rejects scope, wrong challenge method, or unknown query params
    const withScope = new URLSearchParams(valid);
    withScope.set('scope', 'openid');
    expect((await f.http.handle(new Request(`${ORIGIN}/authorize?${withScope.toString()}`)))?.status).toBe(400);

    const badMethod = new URLSearchParams(valid);
    badMethod.set('code_challenge_method', 'plain');
    expect((await f.http.handle(new Request(`${ORIGIN}/authorize?${badMethod.toString()}`)))?.status).toBe(400);

    const extraKey = new URLSearchParams(valid);
    extraKey.set('extra', '1');
    expect((await f.http.handle(new Request(`${ORIGIN}/authorize?${extraKey.toString()}`)))?.status).toBe(400);
  });

  it('handles GET /authorize?request=... for unauthenticated, browser auto-approve, program consent, and empty templates', async () => {
    const f = makeAuthorizeFixture();

    // Invalid nonce or invalid hint -> 400
    expect((await f.http.handle(new Request(`${ORIGIN}/authorize?request=short`)))?.status).toBe(400);
    expect((await f.http.handle(new Request(`${ORIGIN}/authorize?request=${NONCE}&preset=bogus`)))?.status).toBe(400);

    // Unauthenticated redirects to /start?return=...
    f.signIn.access.mockResolvedValueOnce(null);
    const unauth = await f.http.handle(new Request(`${ORIGIN}/authorize?request=${NONCE}&preset=ai-agent`));
    expect(unauth?.status).toBe(302);
    expect(unauth?.headers.get('location')).toContain('/start?return=');

    // Browser mode auto-approves
    f.authorization.view.mockResolvedValueOnce({
      mode: 'browser',
      label: 'Browser',
      redirectUri: 'https://site.example.test/__mosetta/identity/callback',
    } as unknown as IIdentityAuthorizationRequest);
    const browserRes = await f.http.handle(new Request(`${ORIGIN}/authorize?request=${NONCE}`));
    expect(browserRes?.status).toBe(302);
    expect(f.authorization.approve).toHaveBeenCalledWith(NONCE, 'access-token', []);

    // Program mode with account callback includes expiry selector & preset default
    const programRes = await f.http.handle(
      new Request(`${ORIGIN}/authorize?request=${NONCE}&preset=ai-agent&project=shop&expires=30d`, { headers: { cookie: 'mosetta_theme=dark' } }),
    );
    expect(programRes?.status).toBe(200);
    const programHtml = await programRes?.text();
    expect(programHtml).toContain('<html lang="en" data-theme="dark">');
    expect(programHtml).toContain('Connect My CLI');
    expect(programHtml).toContain('data-test-id="identity-consent-expires"');
    expect(programHtml).toContain('value="30d" selected');

    // Empty templates renders notice without approve button
    f.authorization.view.mockResolvedValueOnce({
      mode: 'program',
      label: 'Empty App',
      redirectUri: 'http://127.0.0.1:4321/cb',
      view: { templates: [] },
    } as unknown as IIdentityAuthorizationRequest);
    const emptyRes = await f.http.handle(new Request(`${ORIGIN}/authorize?request=${NONCE}`));
    expect(emptyRes?.status).toBe(200);
    const emptyHtml = await emptyRes?.text();
    expect(emptyHtml).toContain('You have no access you can grant for this resource.');
    expect(emptyHtml).not.toContain('identity-consent-approve-button');
  });

  it('enforces CSRF origin, selection validation, deny, and approve with expiry on POST /authorize', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = makeAuthorizeFixture();

    // Missing/wrong Origin -> 403
    const badOrigin = await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'deny' }, { origin: 'https://evil.test' }),
    );
    expect(badOrigin?.status).toBe(403);

    // Invalid decision or unknown field -> 400
    const badDecision = await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'maybe' }),
    );
    expect(badDecision?.status).toBe(400);

    const unknownField = await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'deny', hack: '1' }),
    );
    expect(unknownField?.status).toBe(400);

    // Unauthenticated -> 401
    f.signIn.access.mockResolvedValueOnce(null);
    const noSession = await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'deny' }),
    );
    expect(noSession?.status).toBe(401);

    // Non-program held request -> 400
    f.authorization.confirmation.mockResolvedValueOnce({
      mode: 'browser',
      label: 'B',
      redirectUri: ORIGIN + '/account/program/callback',
    } as unknown as IIdentityAuthorizationRequest);
    expect((await f.http.handle(formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'deny' })))?.status).toBe(400);

    // Expiry on non-account callback -> 400
    f.authorization.confirmation.mockResolvedValueOnce({
      mode: 'program',
      label: 'External',
      redirectUri: 'http://127.0.0.1:4321/cb',
      view: { templates: sampleTemplates() },
    } as unknown as IIdentityAuthorizationRequest);
    expect((await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'approve', expires: '30d', 'template.0': 'yes' }),
    ))?.status).toBe(400);

    // Invalid expiry value -> 400
    expect((await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'approve', expires: 'forever', 'template.0': 'yes' }),
    ))?.status).toBe(400);

    // Invalid template / permission indices -> 400
    expect((await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'approve', 'template.99': 'yes' }),
    ))?.status).toBe(400);
    expect((await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'approve', 'permission.0.99': 'yes' }),
    ))?.status).toBe(400);

    // Approve with empty selection -> 400 consent page with alert
    const emptyApprove = await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'approve', expires: '90d' }),
    );
    expect(emptyApprove?.status).toBe(400);
    expect(await emptyApprove?.text()).toContain('Select a role or at least one operation');

    // Deny -> calls deny() and redirects
    const denied = await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, { request: NONCE, decision: 'deny' }),
    );
    expect(denied?.status).toBe(302);
    expect(f.authorization.deny).toHaveBeenCalledWith(NONCE, 'access-token');

    // Approve with template + individual permission + 90d expiry
    const approved = await f.http.handle(
      formRequest(`${ORIGIN}/authorize`, {
        request: NONCE,
        decision: 'approve',
        expires: '90d',
        'template.0': 'yes',
        'permission.1.0': 'yes',
      }),
    );
    expect(approved?.status).toBe(302);
    expect(f.authorization.approve).toHaveBeenCalledWith(
      NONCE,
      'access-token',
      ['tpl-editor'],
      [{ template: 1, index: 0 }],
      expect.objectContaining({ staticPass: true }),
    );
  });
});

describe('AccountViews', () => {
  it('renders sessions, program keys, ceilings (platform, known, deleted short & long), presets, and pagination', async () => {
    const now = Math.floor(Date.now() / 1000);
    const items: IIdentityAccountFamily[] = [
      sampleFamily({
        id: 'sess-current',
        kind: 'session',
        label: 'Chrome on macOS',
        clientId: null,
        ceiling: null,
      }),
      sampleFamily({
        id: 'sess-expired',
        kind: 'session',
        label: 'Old Browser',
        clientId: null,
        expiresAt: now - 60,
        lastVerifiedAtMs: null,
        ceiling: null,
      }),
      sampleFamily({
        id: 'prog-active',
        kind: 'program',
        label: 'Deploy Key',
        createdAt: now - 100,
        expiresAt: now - 100 + STATIC_PROGRAM_MAX_TTL_SECONDS,
        ceiling: [
          { projectId: 'platform', permission: 'site.create', scopeId: 'common' },
          { projectId: 'proj-alpha', permission: 'content.read', scopeId: 'common' },
          { projectId: 'shortid', permission: 'code.edit', scopeId: 'common' },
          { projectId: 'deleted-project-very-long-identifier', permission: 'code.release', scopeId: 'common' },
        ],
      }),
      sampleFamily({
        id: 'prog-revoked',
        kind: 'program',
        label: 'Revoked Key',
        revokedAt: now - 10,
      }),
    ];

    expect(AccountViews.isEnded(items[0])).toBe(false);
    expect(AccountViews.isEnded(items[1])).toBe(true);
    expect(AccountViews.isEnded(items[3])).toBe(true);

    const view = {
      login: 'alice',
      home: HOME,
      currentSessionId: 'sess-current',
      items,
      projectNames: { 'proj-alpha': 'Alpha Site' },
      before: { createdAt: now - 500, id: 'prev-1' },
      next: { createdAt: now - 1000, id: 'next-1' },
      preset: PROGRAM_KEY_PRESETS[0],
      project: 'shop',
      selectedExpiry: 'never' as const,
      prefilledLabel: 'CI/CD (shop)',
      updated: true,
      canEditProgram: true,
    };
    const response = AccountViews.renderAccountPage({ ...view, kind: 'program', theme: 'dark' });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Signed in as <strong>alice</strong>');
    expect(html).toContain('Program key access updated');
    expect(html).toContain('<html lang="en" data-theme="dark">');
    expect(html).toContain('href="/account?view=sessions">Sessions');
    const sessions = await AccountViews.renderAccountPage({ ...view, kind: 'session' }).text();
    expect(sessions).toContain('This session');
    expect(sessions).toContain('Sign out this session');
    expect(sessions).toContain('Expired');
    expect(sessions).toContain('view=sessions&amp;beforeAt=');
    expect(html).toContain('Revoked');
    expect(sessions).toContain('Not recorded');
    expect(html).toContain('Never (until revoked)');
    expect(html).toContain('Platform account');
    expect(html).toContain('Alpha Site');
    expect(html).toContain('Deleted project (shortid)');
    expect(html).toContain('Deleted project (deleted-\u2026)');
    expect(html).toContain('Edit access');
    expect(html).toContain('Clear ended (1)');
    expect(html).toContain('Older connections');
    expect(html).toContain('Latest connections');

    const emptyRes = AccountViews.renderAccountPage({
      kind: 'program',
      login: 'bob',
      home: HOME,
      currentSessionId: 'sess-none',
      items: [],
      projectNames: {},
      preset: null,
      project: 'demo',
      selectedExpiry: '90d',
      prefilledLabel: 'Key (demo)',
      updated: false,
      canEditProgram: false,
    });
    const emptyHtml = await emptyRes.text();
    expect(emptyHtml).toContain('No program connections on this page.');
    expect(emptyHtml).toContain('Project <code>demo</code> will be opened on the next screen.');
  });
});

describe('IdentityAccountHttp', () => {
  function makeAccountFixture(options: { withAuthorization?: boolean } = {}) {
    const accountBrowser = {
      prepareProgram: vi.fn(() => Promise.resolve({ ok: true as const, value: { authorizationUrl: `${ORIGIN}/authorize?request=${NONCE}` } })),
      completeProgram: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: {
          denied: false,
          issuer: ORIGIN,
          clientId: 'client-cli',
          tokens: {
            staticPass: true,
            accessToken: 'mos_static_token_value',
            refreshToken: '',
            sessionId: 'fam-new',
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            sessionExpiresAt: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      })),
    };
    const signIn = {
      access: vi.fn<() => Promise<string | null>>(() => Promise.resolve('account-token')),
      accountBrowser: vi.fn(() => Promise.resolve(accountBrowser)),
    };
    const account = {
      actor: vi.fn(() => Promise.resolve({ person: { id: 'p1', login: 'alice' }, proof: { sessionId: 'sess-current' } })),
      list: vi.fn(() => Promise.resolve({
        person: { id: 'p1', login: 'alice' },
        proof: { sessionId: 'sess-current' },
        items: [sampleFamily({ id: 'sess-current', kind: 'session' }), sampleFamily({ id: 'prog-1', kind: 'program' })],
        projectNames: { 'proj-alpha': 'Alpha Site' },
        next: null,
      })),
      readProgram: vi.fn<() => Promise<IIdentityAccountFamily | null>>(() => Promise.resolve(sampleFamily({ id: 'prog-1', kind: 'program' }))),
      updateProgramCeiling: vi.fn(() => Promise.resolve(true)),
      revoke: vi.fn(() => Promise.resolve(true)),
      dismiss: vi.fn(() => Promise.resolve(true)),
      dismissEnded: vi.fn(() => Promise.resolve(1)),
    };
    const authorization = options.withAuthorization === false
      ? undefined
      : {
        templates: vi.fn(() => Promise.resolve(sampleTemplates())),
        verifyCeiling: vi.fn((_token: string, chosen: unknown) => Promise.resolve(chosen)),
      };

    const http = new IdentityAccountHttp(
      ORIGIN,
      HOME,
      signIn as never,
      account as unknown as IdentityAccountManager,
      { list: account.list },
      authorization as unknown as IdentityAuthorizationService | undefined,
    );
    return { http, signIn, account, authorization, accountBrowser };
  }

  it('checks constructor origin, path routing, origin, method, CSRF, and unauthenticated flows', async () => {
    const f = makeAccountFixture();
    expect(() => new IdentityAccountHttp(
      ORIGIN + '/bad',
      HOME,
      f.signIn as never,
      f.account as unknown as IdentityAccountManager,
      { list: f.account.list },
    )).toThrow(IdentityError);

    expect(await f.http.handle(new Request(ORIGIN + '/unknown'))).toBeNull();
    expect((await f.http.handle(new Request('https://other.test/account')))?.status).toBe(404);
    expect((await f.http.handle(new Request(ORIGIN + '/account', { method: 'POST' })))?.status).toBe(405);
    expect((await f.http.handle(new Request(ORIGIN + '/account/revoke', { method: 'GET' })))?.status).toBe(405);

    // CSRF origin mismatch on POST -> 403
    const csrf = await f.http.handle(
      formRequest(`${ORIGIN}/account/revoke`, { id: 'prog-1' }, { origin: 'https://evil.test' }),
    );
    expect(csrf?.status).toBe(403);

    // Unauthenticated GET /account redirects to /start?return=...
    f.signIn.access.mockResolvedValueOnce(null);
    const unauthGet = await f.http.handle(new Request(`${ORIGIN}/account?preset=ai-agent`));
    expect(unauthGet?.status).toBe(303);
    expect(unauthGet?.headers.get('location')).toContain('/start?return=');

    // Unauthenticated POST renders sign-in-again page
    f.signIn.access.mockResolvedValueOnce(null);
    const unauthPost = await f.http.handle(formRequest(`${ORIGIN}/account/revoke`, { id: 'prog-1' }));
    expect(unauthPost?.status).toBe(401);

    // POST with query string -> 400
    const postWithQuery = await f.http.handle(formRequest(`${ORIGIN}/account/revoke?x=1`, { id: 'prog-1' }));
    expect(postWithQuery?.status).toBe(400);
  });

  it('handles GET /account, /account/program/edit, and POST /account/program/edit', async () => {
    const f = makeAccountFixture();

    const pageRes = await f.http.handle(new Request(`${ORIGIN}/account?preset=ci-palette&project=shop&updated=1`));
    expect(pageRes?.status).toBe(200);
    expect(await pageRes?.text()).toContain('CI/CD (shop)');
    const sessions = await f.http.handle(new Request(`${ORIGIN}/account?view=sessions`, { headers: { cookie: 'mosetta_theme=light' } }));
    expect(await sessions?.text()).toContain('<html lang="en" data-theme="light">');
    expect(f.account.list).toHaveBeenLastCalledWith({ sessionId: 'sess-current' }, undefined, 'session');
    const theme = await f.http.handle(formRequest(`${ORIGIN}/account/theme`, { theme: 'dark', view: 'session' }));
    expect(theme?.status).toBe(303);
    expect(theme?.headers.get('location')).toBe(ORIGIN + '/account?view=sessions');
    expect(theme?.headers.get('set-cookie')).toContain('mosetta_theme=dark; Path=/;');
    expect(theme?.headers.get('set-cookie')).toContain('SameSite=Lax; Secure');

    // Rejects mixing pagination and preset params
    expect((await f.http.handle(new Request(`${ORIGIN}/account?beforeAt=100&beforeId=a&preset=ai-agent`)))?.status).toBe(400);

    // GET edit page
    const editGet = await f.http.handle(new Request(`${ORIGIN}/account/program/edit?id=prog-1`));
    expect(editGet?.status).toBe(200);
    expect(await editGet?.text()).toContain('CI/CD (shop)');

    // GET edit for ended/missing program -> 403
    f.account.readProgram.mockResolvedValueOnce(null);
    expect((await f.http.handle(new Request(`${ORIGIN}/account/program/edit?id=missing`)))?.status).toBe(403);

    // POST edit with empty selection re-renders edit page with 400
    const editEmpty = await f.http.handle(formRequest(`${ORIGIN}/account/program/edit`, { id: 'prog-1' }));
    expect(editEmpty?.status).toBe(400);

    // POST edit with valid role and explicit allowance
    const encodedAllow = encodeAllowanceValue({ projectId: 'proj-alpha', permission: 'code.release', scopeId: 'common' });
    const editSaved = await f.http.handle(formRequest(`${ORIGIN}/account/program/edit`, {
      id: 'prog-1',
      'role.0': 'tpl-editor',
      'allow.1.0': encodedAllow,
    }));
    expect(editSaved?.status).toBe(303);
    expect(editSaved?.headers.get('location')).toBe(`${ORIGIN}/account?updated=1`);
    expect(f.authorization?.verifyCeiling).toHaveBeenCalledOnce();
    expect(f.account.updateProgramCeiling).toHaveBeenCalledWith('account-token', 'prog-1', expect.any(Array));

    // updateProgramCeiling returning false -> 403
    f.account.updateProgramCeiling.mockResolvedValueOnce(false);
    const editFailed = await f.http.handle(formRequest(`${ORIGIN}/account/program/edit`, {
      id: 'prog-1',
      'role.0': 'tpl-editor',
    }));
    expect(editFailed?.status).toBe(403);

    // Without authorization service -> 503
    const noAuthz = makeAccountFixture({ withAuthorization: false });
    expect((await noAuthz.http.handle(new Request(`${ORIGIN}/account/program/edit?id=prog-1`)))?.status).toBe(503);
    expect((await noAuthz.http.handle(formRequest(`${ORIGIN}/account/program/edit`, { id: 'prog-1' })))?.status).toBe(503);
  });

  it('handles program start, callback, revoke, delete, and clear-ended', async () => {
    const f = makeAccountFixture();

    // Start program preserves preset/project/expires on authorizationUrl
    const started = await f.http.handle(formRequest(`${ORIGIN}/account/program/start`, {
      label: 'Deploy Key',
      preset: 'ai-agent',
      project: 'shop',
      expires: '90d',
    }));
    expect(started?.status).toBe(303);
    const loc = new URL(started!.headers.get('location')!);
    expect(loc.pathname).toBe('/authorize');
    expect(loc.searchParams.get('preset')).toBe('ai-agent');
    expect(loc.searchParams.get('project')).toBe('shop');
    expect(loc.searchParams.get('expires')).toBe('90d');

    // Callback success & denied
    const cbOk = await f.http.handle(new Request(`${ORIGIN}/account/program/callback?state=st1&code=code1`));
    expect(cbOk?.status).toBe(200);
    expect(await cbOk?.text()).toContain('mos_static_token_value');

    f.accountBrowser.completeProgram.mockResolvedValueOnce({
      ok: true as const,
      value: { denied: true } as never,
    });
    const cbDenied = await f.http.handle(new Request(`${ORIGIN}/account/program/callback?state=st1&error=access_denied`));
    expect(cbDenied?.status).toBe(200);

    // Revoke another family -> redirects to /account without clearing cookie
    const revokeOther = await f.http.handle(formRequest(`${ORIGIN}/account/revoke`, { id: 'prog-1' }));
    expect(revokeOther?.status).toBe(303);
    expect(revokeOther?.headers.get('location')).toBe(`${ORIGIN}/account`);
    expect(revokeOther?.headers.get('set-cookie')).toBeNull();

    // Revoke self session -> redirects to /signed-out and clears cookie
    const revokeSelf = await f.http.handle(formRequest(`${ORIGIN}/account/revoke`, { id: 'sess-current' }));
    expect(revokeSelf?.status).toBe(303);
    expect(revokeSelf?.headers.get('location')).toBe(`${ORIGIN}/signed-out`);
    expect(revokeSelf?.headers.get('set-cookie')).toContain('Max-Age=0');

    // Revoke returns false -> 403; extra fields -> 400
    f.account.revoke.mockResolvedValueOnce(false);
    expect((await f.http.handle(formRequest(`${ORIGIN}/account/revoke`, { id: 'prog-1' })))?.status).toBe(403);
    expect((await f.http.handle(formRequest(`${ORIGIN}/account/revoke`, { id: 'prog-1', extra: '1' })))?.status).toBe(400);

    // Delete family
    const deleted = await f.http.handle(formRequest(`${ORIGIN}/account/delete`, { id: 'prog-1' }));
    expect(deleted?.status).toBe(303);
    f.account.dismiss.mockResolvedValueOnce(false);
    expect((await f.http.handle(formRequest(`${ORIGIN}/account/delete`, { id: 'prog-1' })))?.status).toBe(403);

    // Clear ended
    const cleared = await f.http.handle(formRequest(`${ORIGIN}/account/clear-ended`, { kind: 'program' }));
    expect(cleared?.status).toBe(303);
    expect(f.account.dismissEnded).toHaveBeenCalledWith('account-token', 'program');
    expect((await f.http.handle(formRequest(`${ORIGIN}/account/clear-ended`, { kind: 'other' })))?.status).toBe(400);
  });
});

describe('IdentityInvitationHttp', () => {
  function makeInvitationFixture() {
    const invitations = {
      list: vi.fn(() => Promise.resolve([{ id: 'inv-1', state: 'pending' }])),
      create: vi.fn(() => Promise.resolve({ id: 'inv-2', expiresAtMs: 1_900_000_000_000, secret: INVITE_SECRET })),
      revoke: vi.fn(() => Promise.resolve(undefined)),
      view: vi.fn(() => Promise.resolve({
        id: 'inv-1',
        revision: 3,
        receiverId: 'person-2',
        projectTitle: 'Alpha Site',
        state: 'pending',
        roles: [{ id: 'r1', title: 'Editor' }],
      })),
      accept: vi.fn(() => Promise.resolve(undefined)),
    };
    const runtime = vi.fn(() => invitations as unknown as SqlProjectInvitations);
    const signIn = { access: vi.fn<() => Promise<string | null>>(() => Promise.resolve('cookie-token')) };
    const http = new IdentityInvitationHttp(ORIGIN, runtime, signIn);
    return { http, invitations, runtime, signIn };
  }

  it('handles /v1/invitations API with strict Bearer auth, list, create, revoke, and error responses', async () => {
    const f = makeInvitationFixture();

    expect(await f.http.handle(new Request(`${ORIGIN}/other`))).toBeNull();
    expect(await f.http.handle(new Request('https://other.test/v1/invitations'))).toBeNull();

    // No Authorization header -> 401 JSON (never falls back to cookie)
    const noAuth = await f.http.handle(new Request(`${ORIGIN}/v1/invitations?projectId=proj-1`));
    expect(noAuth?.status).toBe(401);
    expect(noAuth?.headers.get('referrer-policy')).toBe('no-referrer');

    // Malformed Authorization -> 401
    const badAuth = await f.http.handle(new Request(`${ORIGIN}/v1/invitations?projectId=proj-1`, {
      headers: { authorization: 'Basic abc' },
    }));
    expect(badAuth?.status).toBe(401);

    // GET list
    const listRes = await f.http.handle(new Request(`${ORIGIN}/v1/invitations?projectId=proj-1`, {
      headers: { authorization: 'Bearer tok-1' },
    }));
    expect(listRes?.status).toBe(200);
    expect(await listRes?.json()).toEqual([{ id: 'inv-1', state: 'pending' }]);
    expect(f.runtime).toHaveBeenCalledWith('tok-1');

    // POST create
    const createRes = await f.http.handle(new Request(`${ORIGIN}/v1/invitations?projectId=proj-1`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
      body: JSON.stringify({ do: 'create', revision: 1, roleIds: ['r1'] }),
    }));
    expect(createRes?.status).toBe(200);
    expect(await createRes?.json()).toEqual({
      id: 'inv-2',
      expiresAtMs: 1_900_000_000_000,
      url: `${ORIGIN}/invite?secret=${INVITE_SECRET}`,
    });

    // POST revoke
    const revokeRes = await f.http.handle(new Request(`${ORIGIN}/v1/invitations?projectId=proj-1`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
      body: JSON.stringify({ do: 'revoke', revision: 2, id: 'inv-1' }),
    }));
    expect(revokeRes?.status).toBe(200);
    expect(await revokeRes?.json()).toEqual({ revoked: true });

    // POST invalid command -> 400
    const badCmd = await f.http.handle(new Request(`${ORIGIN}/v1/invitations?projectId=proj-1`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
      body: JSON.stringify({ do: 'unknown' }),
    }));
    expect(badCmd?.status).toBe(400);

    // Unsupported method -> 405
    const badMethod = await f.http.handle(new Request(`${ORIGIN}/v1/invitations?projectId=proj-1`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer tok-1' },
    }));
    expect(badMethod?.status).toBe(405);
  });

  it('handles /invite browser flow: secret capture, sign-in redirect, view, CSRF-checked accept, and cookie clear', async () => {
    const f = makeInvitationFixture();

    // Capture secret -> sets HttpOnly cookie and redirects 303 to /invite
    const captured = await f.http.handle(new Request(`${ORIGIN}/invite?secret=${INVITE_SECRET}`));
    expect(captured?.status).toBe(303);
    expect(captured?.headers.get('location')).toBe(`${ORIGIN}/invite`);
    expect(captured?.headers.get('set-cookie')).toContain(`__Host-mosetta-invitation=${INVITE_SECRET}`);

    // Invalid secret or extra query params -> 400 HTML
    expect((await f.http.handle(new Request(`${ORIGIN}/invite?secret=short`)))?.status).toBe(400);
    expect((await f.http.handle(new Request(`${ORIGIN}/invite?secret=${INVITE_SECRET}&extra=1`)))?.status).toBe(400);
    expect((await f.http.handle(new Request(`${ORIGIN}/invite?foo=bar`)))?.status).toBe(400);

    // Missing invitation cookie -> 400 HTML
    expect((await f.http.handle(new Request(`${ORIGIN}/invite`)))?.status).toBe(400);

    const inviteCookie = `__Host-mosetta-invitation=${INVITE_SECRET}`;

    // Unauthenticated -> redirects to /start?return=...
    f.signIn.access.mockResolvedValueOnce(null);
    const unauth = await f.http.handle(new Request(`${ORIGIN}/invite`, { headers: { cookie: inviteCookie } }));
    expect(unauth?.status).toBe(303);
    expect(unauth?.headers.get('location')).toContain('/start?return=');

    // Authenticated GET pending invitation
    const viewPending = await f.http.handle(new Request(`${ORIGIN}/invite`, { headers: { cookie: inviteCookie } }));
    expect(viewPending?.status).toBe(200);
    const pendingHtml = await viewPending?.text();
    expect(pendingHtml).toContain('Join Alpha Site');
    expect(pendingHtml).toContain('Accept project roles');

    // Authenticated GET non-pending invitation (uses Bearer header over cookie)
    f.invitations.view.mockResolvedValueOnce({
      id: 'inv-1',
      revision: 3,
      receiverId: 'person-2',
      projectTitle: 'Alpha Site',
      state: 'accepted',
      roles: [{ id: 'r1', title: 'Editor' }],
    });
    const viewAccepted = await f.http.handle(new Request(`${ORIGIN}/invite`, {
      headers: { cookie: inviteCookie, authorization: 'Bearer explicit-tok' },
    }));
    expect(viewAccepted?.status).toBe(200);
    expect(f.runtime).toHaveBeenCalledWith('explicit-tok');
    expect(await viewAccepted?.text()).toContain('This invitation is accepted.');

    // PUT -> 405
    const badMethod = await f.http.handle(new Request(`${ORIGIN}/invite`, {
      method: 'PUT',
      headers: { cookie: inviteCookie },
    }));
    expect(badMethod?.status).toBe(405);

    // POST wrong origin -> 403
    const badOrigin = await f.http.handle(
      formRequest(`${ORIGIN}/invite`, { id: 'inv-1', revision: '3', receiverId: 'person-2' }, {
        origin: 'https://evil.test',
        cookie: inviteCookie,
      }),
    );
    expect(badOrigin?.status).toBe(403);

    // POST invalid form revision -> 400
    const badRevision = await f.http.handle(
      formRequest(`${ORIGIN}/invite`, { id: 'inv-1', revision: 'abc', receiverId: 'person-2' }, {
        cookie: inviteCookie,
      }),
    );
    expect(badRevision?.status).toBe(400);

    // POST valid accept -> clears invitation cookie
    const accepted = await f.http.handle(
      formRequest(`${ORIGIN}/invite`, { id: 'inv-1', revision: '3', receiverId: 'person-2' }, {
        cookie: inviteCookie,
      }),
    );
    expect(accepted?.status).toBe(200);
    expect(f.invitations.accept).toHaveBeenCalledWith(INVITE_SECRET, {
      id: 'inv-1',
      revision: 3,
      receiverId: 'person-2',
    });
    expect(accepted?.headers.get('set-cookie')).toContain('Max-Age=0');
  });
});
