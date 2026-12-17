import { describe, expect, it } from 'vitest';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  CurrentProjectAccessCache,
  IdentityError,
} from '../../identity/src/identity';
import {
  AUTH_INTERNAL_PREFIX,
  AuthHttpClient,
  AuthServiceHttp,
  IdentityReplies,
  MemoryBrowserSessionStore,
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  identityConsumerOf,
  identityVerifierOf,
} from '../src/auth-service';
import {
  INTERNAL_SECRET_HEADER,
  ProjectAuthorizationHttp,
  ProjectAuthorizationHttpClient,
  ProjectPermissionCatalogues,
  RegistryIdentityConsent,
  RegistryProjectAuthorization,
} from '../../host-platform/src/host-platform';
import { SqlRegistry } from '../../tenancy/src/tenancy';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';

describe('@mosetta/auth-service portable HTTP service (no Cloudflare)', () => {
  async function standaloneStack(options: {
    internalSecret?: string;
    serverInternalSecret?: string | null;
    identityAdapter?: 'none' | 'workos';
    workosApiKey?: string;
    clientAuthentication?: 'client_secret_post' | 'client_secret_basic';
  } = {}) {
    const raw = migrated();
    const db = d1Like(raw);
    const registry = new SqlRegistry(db);
    const owner = await registry.signIn({ issuer: 'https://oidc.example', subject: 'sub-alice', login: 'alice' });
    await registry.setProjectLimit(owner, 5);
    const created = await registry.create({ subdomain: 'shop', owner });
    if (!created.ok) throw new Error('expected project');
    const project = created.project;
    await registry.setStatus(project.id, 'active');
    raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(project.id);

    const catalogues = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })), Date.now, 0);
    const providers = () => [{ name: 'pub', source: 'host', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://cdn.example/' } }];
    const authzSource = new RegistryProjectAuthorization(registry, providers, catalogues);
    const consentSource = new RegistryIdentityConsent(registry, providers, catalogues, {
      projectsDomain: 'mosetta.app',
      platformDomain: 'mosetta.org',
      cabinetOrigin: 'https://platform.mosetta.org',
    });

    const internalSecret = options.internalSecret ?? 'portable-internal-secret-value';
    const projectAuthHttp = new ProjectAuthorizationHttp({
      snapshot: (personId, projectId, fresh) => authzSource.read(personId, projectId, fresh),
      consentTemplates: (personId, resource) => consentSource.templates(personId, resource),
      browserOrigin: (origin, projectId) => consentSource.browser(origin, projectId),
    }, internalSecret);
    const projectAuthClient = new ProjectAuthorizationHttpClient({
      baseUrl: 'https://platform.internal',
      secret: internalSecret,
      fetch: { fetch: async (request) => (await projectAuthHttp.handle(request)) ?? new Response(null, { status: 404 }) },
    });

    const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const privateKey = { ...await crypto.subtle.exportKey('jwk', generated.privateKey), kid: 'portable-k1' };
    const issuer = 'https://auth.example.test';
    const audience = 'mosetta:portable';
    const config = {
      db,
      binding: projectAuthClient,
      keys: new AccessKeyRepository({ keys: [privateKey] }, 'portable-k1'),
      policy: new AccessPassPolicy({ issuer, audience }),
      cache: new CurrentProjectAccessCache(null, Date.now, 0),
      ttlMs: 0,
    };

    const runtimeOf = () => createIdentityRuntime(config);
    const sessions = new MemoryBrowserSessionStore(runtimeOf, () => issuer);
    const server = new AuthServiceHttp({
      origin: issuer,
      internalSecret: options.serverInternalSecret === null ? undefined : (options.serverInternalSecret ?? internalSecret),
      runtime: runtimeOf,
      sessions: () => sessions,
      invitations: (token) => createInvitationRuntime(config, token, 60_000),
      signInConfig: (current) => createSignInConfig(config, current, {
        issuer: 'https://idp.example',
        clientId: 'client-123',
        clientSecret: 'secret-456',
        clientAuthentication: options.clientAuthentication,
        identityAdapter: options.identityAdapter,
        workosApiKey: options.workosApiKey,
        cabinetOrigin: 'https://platform.mosetta.org',
        sessions,
      }),
    });

    const authFetcher = { fetch: (request: Request) => server.handle(request) };
    const client = new AuthHttpClient({ baseUrl: issuer, secret: internalSecret, fetch: authFetcher });

    return { db, registry, owner, project, issuer, audience, internalSecret, server, authFetcher, client, runtimeOf, config, sessions };
  }

  it('serves public discovery/JWKS and protects /internal/* with a mandatory shared secret over plain HTTP fetch', async () => {
    const s = await standaloneStack();
    const jwksRes = await s.server.handle(new Request(`${s.issuer}/.well-known/jwks.json`));
    expect(jwksRes.status).toBe(200);
    const jwks = await jwksRes.json() as { keys: { kid: string }[] };
    expect(jwks.keys[0]?.kid).toBe('portable-k1');

    const metadataRes = await s.server.handle(new Request(`${s.issuer}/.well-known/oauth-authorization-server`));
    expect(metadataRes.status).toBe(200);

    // Unauthenticated or wrong-secret calls to /internal/* are rejected with 401.
    const noSecret = await s.server.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'anything' }),
    }));
    expect(noSecret.status).toBe(401);

    const badSecret = await s.server.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [INTERNAL_SECRET_HEADER]: 'wrong-secret' },
      body: JSON.stringify({ token: 'anything' }),
    }));
    expect(badSecret.status).toBe(401);

    // Fail-closed 503 when internal secret is not configured.
    const unconfigured = await standaloneStack({ serverInternalSecret: null });
    const unconfiguredRes = await unconfigured.server.handle(new Request(`${unconfigured.issuer}${AUTH_INTERNAL_PREFIX}/profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [INTERNAL_SECRET_HEADER]: 'anything' },
      body: JSON.stringify({ token: 'anything' }),
    }));
    expect(unconfiguredRes.status).toBe(503);
  });

  it('completes full pass issuance, consumer verification, delegation, refresh and browser session lifecycle over HTTP', async () => {
    const s = await standaloneStack();
    const issued = await s.runtimeOf().manager.open({ personId: s.owner.id, kind: 'session', label: 'Portable Browser' });

    // Consumer resolves identity purely through HTTP Fetcher + shared internal secret (no Cloudflare RPC).
    const consumerEnv = {
      IDENTITY_ISSUER: s.issuer,
      IDENTITY_AUDIENCE: s.audience,
      IDENTITY_INTERNAL_SECRET: s.internalSecret,
      IDENTITY_AUTHORITY: s.authFetcher,
    };
    const verifier = identityVerifierOf(consumerEnv);
    const proof = await verifier.verify(issued.accessToken);
    expect(proof.personId).toBe(s.owner.id);

    const consumer = identityConsumerOf(consumerEnv);
    const req = new Request('https://shop.mosetta.app/api/test', {
      headers: { authorization: `Bearer ${issued.accessToken}` },
    });
    const caller = await consumer.caller(req, s.project.id);
    expect(caller?.person.id).toBe(s.owner.id);
    expect(caller?.current.may).toContainEqual({ projectId: s.project.id, permission: '*', scopeId: '*' });

    // Delegation over /internal/delegate
    const delegated = IdentityReplies.value(await s.client.delegate(issued.accessToken, {
      via: 'service:assistant',
      projects: [{ projectId: s.project.id }],
    }));
    const delegatedCaller = await consumer.caller(
      new Request('https://shop.mosetta.app/api/test', { headers: { authorization: `Bearer ${delegated.accessToken}` } }),
      s.project.id,
    );
    expect(delegatedCaller?.proof.kind).toBe('delegated');

    // Browser session prepare -> revoke over /internal/browser/*
    const started = IdentityReplies.value(await s.client.prepareBrowser({
      origin: 'https://shop.mosetta.app',
      projectId: s.project.id,
      returnTo: '/workbench',
    }));
    expect(started.authorizationUrl).toContain(`${s.issuer}/authorize?request=`);
    const revokedEmpty = IdentityReplies.value(await s.client.revokeBrowser('https://shop.mosetta.app', started.cookie));
    expect(revokedEmpty).toBe(false);
  });

  it('defaults to pure OIDC without WORKOS_API_KEY and activates WorkosUserIdentities only when explicitly configured', async () => {
    const s = await standaloneStack();
    const runtime = s.runtimeOf();

    // Pure OIDC works with zero WorkOS credentials and supports configurable client_secret_basic.
    const pureConfig = createSignInConfig(s.config, runtime, {
      issuer: 'https://custom-idp.example',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      clientAuthentication: 'client_secret_basic',
      sessions: s.sessions,
    });
    const person = await pureConfig.people.signIn({
      issuer: 'https://custom-idp.example',
      subject: 'custom-sub-1',
      name: 'Bob',
      emailVerified: true,
    });
    expect(person.login).toBe('bob');

    // Opt-in WorkOS mode fails closed if WORKOS_API_KEY is missing.
    expect(() => createSignInConfig(s.config, runtime, {
      issuer: 'https://workos.example',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      identityAdapter: 'workos',
      sessions: s.sessions,
    })).toThrow(IdentityError);
  });

  it('emits Server-Timing diagnostics on /authorize begin and show without leaking tokens', async () => {
    const s = await standaloneStack();
    const reg = await s.server.handle(new Request(`${s.issuer}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Timing Probe',
        redirect_uris: ['https://app.example/cb'],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    }));
    expect(reg.status).toBe(201);
    const { client_id: clientId } = await reg.json() as { client_id: string };

    const begin = await s.server.handle(new Request(
      `${s.issuer}/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://app.example/cb')}&response_type=code&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=st1`,
    ));
    expect(begin.status).toBe(302);
    const beginTiming = begin.headers.get('server-timing') ?? '';
    expect(beginTiming).toMatch(/auth;dur=\d+/);
    expect(beginTiming).toMatch(/begin;dur=\d+/);
    expect(beginTiming).toMatch(/authorize;dur=\d+/);

    const opened = await s.runtimeOf().manager.open({ personId: s.owner.id, kind: 'session', label: 'Browser' });
    const location = begin.headers.get('location')!;
    const show = await s.server.handle(new Request(location, {
      headers: { authorization: `Bearer ${opened.accessToken}` },
    }));
    expect(show.status).toBe(200);
    const showTiming = show.headers.get('server-timing') ?? '';
    expect(showTiming).toMatch(/auth;dur=\d+/);
    expect(showTiming).toMatch(/session;dur=\d+/);
    expect(showTiming).toMatch(/view;dur=\d+;desc="templates=\d+"/);
    expect(showTiming).toMatch(/authorize;dur=\d+/);
    expect(showTiming).not.toContain(opened.accessToken);
    expect(showTiming).not.toContain(s.owner.id);
  });
});
