import { describe, expect, it } from 'vitest';
import {
  INTERNAL_SECRET_HEADER,
  InternalSecretGuard,
  PROJECT_AUTHORIZATION_PREFIX,
  ProjectAuthorizationHttp,
  ProjectAuthorizationHttpClient,
  ProjectPermissionCatalogues,
  RegistryIdentityConsent,
  RegistryProjectAuthorization,
  constantTimeEqual,
  handleMembers,
  handleScopes,
  projectHostOf,
  stripInternalHeaders,
} from '../../host-platform/src/host-platform';
import { PLATFORM_INTERNAL_PREFIX, PlatformInternalClient } from '../../host-platform/src/bridges';
import { PlatformInternalHttp } from '../../host-platform/src/authorities';
import { invalidatePublicProjectRecord, publicRegistryFor } from '../../host-platform/src/wiring/platformWiring';
import { MemoryRegistry } from '../../tenancy/src/memory';
import { SqlRegistry } from '../../tenancy/src/tenancy';
import { d1Like, migrated } from '../tenancy/sqlite';
import { ProjectScopeRegistry } from '../../tenancy/src/scopeRegistry';
import { SITE_PERMISSIONS } from '../../content/src/access';

describe('@mosetta/host-platform portable host services (no Cloudflare)', () => {
  it('enforces constant-time shared-secret authentication on /internal/project-authorization/* and fails closed when unconfigured', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);

    const unconfigured = new InternalSecretGuard(undefined);
    expect(unconfigured.configured).toBe(false);
    expect(unconfigured.check(new Request('https://platform.internal/test'))?.status).toBe(503);

    const guard = new InternalSecretGuard('top-secret-value');
    expect(guard.configured).toBe(true);
    expect(guard.check(new Request('https://platform.internal/test'))?.status).toBe(401);
    expect(guard.check(new Request('https://platform.internal/test', { headers: { [INTERNAL_SECRET_HEADER]: 'wrong' } }))?.status).toBe(401);
    expect(guard.check(new Request('https://platform.internal/test', { headers: { [INTERNAL_SECRET_HEADER]: 'top-secret-value' } }))).toBeNull();
  });

  it('serves RegistryProjectAuthorization and RegistryIdentityConsent over portable HTTP fetch', async () => {
    const registry = new MemoryRegistry();
    const owner = await registry.signIn({ issuer: 'https://oidc.example', subject: 'sub-1', login: 'alice' });
    await registry.setProjectLimit(owner, 5);
    const created = await registry.create({ subdomain: 'myblog', owner });
    if (!created.ok) throw new Error('expected project creation');
    const project = created.project;
    await registry.setStatus(project.id, 'active');

    const distribution = {
      id: '@mosetta/assistant@1.0.0/__palette__/distribution',
      reference: { namespace: '@mosetta/assistant', name: '@mosetta/assistant', type: 'distribution', version: '1.0.0' },
      permissions: [
        { name: '@mosetta/assistant.use', target: 'resource', title: 'Use assistants', about: 'Ask assistants to help' },
      ],
    };
    const storeFetch: typeof fetch = (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/index.json') return Promise.resolve(Response.json({ version: 1, palettes: { '@mosetta/assistant': { latest: '1.0.0', versions: ['1.0.0'] } } }));
      if (url.pathname === '/@mosetta/assistant@1.0.0/manifest.json') return Promise.resolve(Response.json({ version: 1, pkg: '@mosetta/assistant', release: '1.0.0', entities: [distribution] }));
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const catalogues = new ProjectPermissionCatalogues(storeFetch, Date.now, 0);
    const providers = () => [{ name: 'pub', source: 'host', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://cdn.example/' } }];

    const authorization = new RegistryProjectAuthorization(registry, providers, catalogues);
    const consent = new RegistryIdentityConsent(registry, providers, catalogues, {
      projectsDomain: 'mosetta.app',
      platformDomain: 'mosetta.org',
      cabinetOrigin: 'https://platform.mosetta.org',
    });

    expect(projectHostOf(project, { projectsDomain: 'mosetta.app', platformDomain: 'mosetta.org' })).toBe('myblog.mosetta.app');

    const secret = 'shared-internal-secret-12345';
    const http = new ProjectAuthorizationHttp({
      snapshot: (personId, projectId, fresh) => authorization.read(personId, projectId, fresh),
      consentTemplates: (personId, resource) => consent.templates(personId, resource),
      browserOrigin: (origin, projectId) => consent.browser(origin, projectId),
    }, secret);

    // Unauthenticated request to internal HTTP handler is rejected with 401.
    const rejected = await http.handle(new Request(`https://platform.internal${PROJECT_AUTHORIZATION_PREFIX}/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personId: owner.id, projectId: project.id, fresh: true }),
    }));
    expect(rejected?.status).toBe(401);

    // Authenticated portable HTTP client works identically over plain fetch.
    const client = new ProjectAuthorizationHttpClient({
      baseUrl: 'https://platform.internal',
      secret,
      fetch: { fetch: async (request) => (await http.handle(request)) ?? new Response(null, { status: 404 }) },
    });

    const snapshot = await client.snapshot(owner.id, project.id, true);
    expect(snapshot.projectId).toBe(project.id);
    expect(snapshot.operations.some((op) => op.name === '@mosetta/assistant.use')).toBe(true);
    expect(snapshot.may).toContainEqual({ projectId: project.id, permission: '*', scopeId: '*' });

    const templates = await client.consentTemplates(owner.id, 'https://myblog.mosetta.app');
    expect(templates.length).toBeGreaterThanOrEqual(2);
    expect(await client.browserOrigin('https://myblog.mosetta.app', project.id)).toBe(true);
    expect(await client.browserOrigin('https://evil.example', project.id)).toBe(false);
    expect(await client.browserOrigin('https://platform.mosetta.org')).toBe(true);

    // Members and scopes doors work standalone over MemoryRegistry without Cloudflare.
    const membersRes = await handleMembers(new Request('https://blog.mosetta.app/__mosetta__/members'), {
      state: () => registry.roleState(project.id, [owner.id]),
      members: () => registry.members(project.id),
      scopes: () => registry.scopes(project.id),
      permissions: () => Promise.resolve([...SITE_PERMISSIONS]),
      change: (rev, actor, change, ops) => registry.changeRoles(project.id, rev, actor, change, ops),
    }, { userId: owner.id });
    expect(membersRes.status).toBe(200);
    const membersData = await membersRes.json() as { manage: boolean; assign: boolean };
    expect(membersData).toMatchObject({ manage: true, assign: true });

    const scopesRes = await handleScopes(new Request('https://blog.mosetta.app/__mosetta__/scopes'), {
      state: () => registry.roleState(project.id, [owner.id]),
      scopes: () => registry.scopes(project.id),
      permissions: () => Promise.resolve([...SITE_PERMISSIONS]),
      change: (rev, actor, change, ops) => new ProjectScopeRegistry(registry, ops).change(project.id, rev, actor, change),
    }, { userId: owner.id });
    expect(scopesRes.status).toBe(200);
    const scopesData = await scopesRes.json() as { create: boolean; scopes: { id: string }[] };
    expect(scopesData.create).toBe(true);
    expect(scopesData.scopes.some((scope) => scope.id === 'common')).toBe(true);
  });

  it('routes all 7 platform authority domains over secret-guarded /internal/platform/* HTTP without Cloudflare RPC', async () => {
    const secret = 'platform-internal-http-secret';
    const guard = new InternalSecretGuard(secret);
    const tagged = new Request('https://api.internal/v1/test', {
      headers: { [INTERNAL_SECRET_HEADER]: secret, 'x-custom': 'keep' },
    });
    expect(guard.matches(tagged)).toBe(true);
    expect(guard.matches(new Request('https://api.internal/v1/test'))).toBe(false);
    const stripped = stripInternalHeaders(tagged);
    expect(stripped.headers.has(INTERNAL_SECRET_HEADER)).toBe(false);
    expect(stripped.headers.get('x-custom')).toBe('keep');

    const admission = {
      slot: 'content' as const,
      seal: { deploymentId: 'dep-1', revision: 1, pinId: 'pin-1' },
      admission: { mode: 'release' as const, moduleId: 'm1', sourceUrl: 'https://code.invalid/m1.js', source: { store: 'provider-private' as const, path: 'm1.js', integrity: 'sha256-' + 'A'.repeat(43) + '=' } },
    };
    const seen: string[] = [];
    const server = new PlatformInternalHttp({
      content: {
        bindContent: () => Promise.resolve(admission),
        command: (projectId, pass, body) => Promise.resolve({ status: 200, body: { ok: true, projectId, pass, body } }),
        siteIcon: (projectId, pass, body) => Promise.resolve({ status: 200, body: { ok: true, icon: projectId, pass, body } }),
      },
      projectMemory: {
        bindProjectMemory: () => Promise.resolve(admission),
        command: (projectId, pass, body) => Promise.resolve({ status: 200, body: { ok: true, memory: projectId, pass, body } }),
      },
      personal: {
        admit: () => Promise.resolve({ ok: true, value: { ...admission, slot: 'personal' } }),
        check: (bound) => Promise.resolve({ ok: true, value: bound }),
        invoke: (props, req) => {
          seen.push('personal:' + props.personId + ':' + req.url);
          return Promise.resolve(Response.json({ ok: true, via: 'personal' }));
        },
      },
      control: {
        admit: () => Promise.resolve({ ok: true, value: { ...admission, slot: 'platform' } }),
        check: (bound) => Promise.resolve({ ok: true, value: bound }),
        invoke: (props, req) => {
          seen.push('control:' + props.personId + ':' + req.url);
          return Promise.resolve(Response.json({ ok: true, via: 'control' }));
        },
      },
      resourceRead: {
        bind: (projectId, originalPass) => Promise.resolve({
          ok: true,
          value: { projectId, originalPass, invocationId: 'inv-1', credentialExpiresAtMs: Date.now() + 60_000, original: {} as never },
        }),
        fetch: (props, req) => Promise.resolve(new Response(`read:${props.projectId}:${new URL(req.url).pathname}`)),
      },
      preview: {
        issue: (_projectId, _pass, previewToken) => Promise.resolve({ ok: true, value: { ticket: 't:' + previewToken } as never }),
        open: (projectId, previewToken) => Promise.resolve({
          ok: true,
          value: {
            props: {
              claims: {
                type: 'mosetta.resource-preview.v1',
                projectId,
                kind: 'pages',
                lookupKey: 'pages/home',
                resourceId: 'r1',
                incarnation: 'i1',
                accessVersion: 1,
                sourceKey: 'a'.repeat(64),
                sourceGeneration: 1,
                expiresAtMs: Date.now() + 60_000,
                previewToken,
                nonce: 'n1',
              },
            },
            isolationKey: 'iso-1',
          },
        }),
        fetch: (props, req) => Promise.resolve(new Response(`preview:${props.claims.projectId}:${new URL(req.url).pathname}`)),
      },
      media: {
        bind: (projectId, source) => Promise.resolve({ ok: true, value: { projectId, source } }),
        fetch: (req, props) => Promise.resolve(Response.json({ path: new URL(req.url).pathname, projectId: props?.projectId ?? null })),
      },
    }, secret);

    // Rejects unauthenticated calls with 401
    const unauth = await server.handle(new Request(`https://platform.internal${PLATFORM_INTERNAL_PREFIX}/content/bind`, { method: 'POST', body: '{}' }));
    expect(unauth?.status).toBe(401);

    const client = new PlatformInternalClient({
      baseUrl: 'https://platform.internal',
      secret,
      fetch: { fetch: async (req) => (await server.handle(req)) ?? new Response(null, { status: 404 }) },
    });

    expect(await client.contentAuthority().bindContent({} as never)).toEqual(admission);
    expect(await client.contentAuthority().command('p1', 'tok', '{"a":1}')).toEqual({ status: 200, body: { ok: true, projectId: 'p1', pass: 'tok', body: '{"a":1}' } });
    expect(await client.contentAuthority().siteIcon!('p1', 'tok', '{}')).toEqual({ status: 200, body: { ok: true, icon: 'p1', pass: 'tok', body: '{}' } });
    expect(await client.projectMemoryAuthority().projectMemory('p1', 'tok', '{}', admission)).toEqual({ status: 200, body: { ok: true, memory: 'p1', pass: 'tok', body: '{}' } });

    const personalRes = await client.personalAuthority().invoke({ credential: 'tok', expiresAtMs: 1, projectId: 'p1', personId: 'u1', sessionId: 's1', tokenId: 't1', admission: admission.admission, sourcePolicy: { ...admission, slot: 'personal' } }, new Request('https://personal-memory.invalid/v1/personal-memory', { method: 'POST', body: '{}' }));
    expect(await personalRes.json()).toEqual({ ok: true, via: 'personal' });

    const controlRes = await client.platformAuthority().invoke({ credential: 'tok', expiresAtMs: 1, projectId: 'p1', personId: 'u1', sessionId: 's1', tokenId: 't1', admission: admission.admission, sourcePolicy: { ...admission, slot: 'platform' } }, new Request('https://platform.internal/account', { method: 'POST', body: '{}' }));
    expect(await controlRes.json()).toEqual({ ok: true, via: 'control' });

    const storePort = await client.resourceReadAuthority().bindStore('p1', 'tok');
    expect(await (await storePort.fetch(new Request('https://store.internal/pages/home'))).text()).toBe('read:p1:/pages/home');

    const previewOpened = await client.previewAuthority().open('p1', 'home.d1', { ticket: 't:home.d1' } as never);
    expect(previewOpened.ok).toBe(true);
    if (previewOpened.ok) {
      expect(previewOpened.value.isolationKey).toBe('iso-1');
      expect(await (await previewOpened.value.reader.fetch(new Request('https://preview.internal/doc'))).text()).toBe('preview:p1:/doc');
    }

    const mediaBound = await client.mediaAuthority().bindMedia('p1', admission);
    expect(await (await mediaBound.fetch(new Request('https://site.invalid/__mosetta__/private/media/p1/__mosetta__/media/upload', { method: 'POST', body: '{}' }))).json()).toEqual({
      path: '/__mosetta__/private/media/p1/__mosetta__/media/upload',
      projectId: 'p1',
    });
    expect(seen).toEqual([
      'personal:u1:https://personal-memory.invalid/v1/personal-memory',
      'control:u1:https://platform.internal/account',
    ]);
  });

  it('evicts cached public project records immediately when invalidatePublicProjectRecord is called', async () => {
    const db = d1Like(migrated());
    const sqlRegistry = new SqlRegistry(db);
    const owner = await sqlRegistry.signIn({ issuer: 'https://oidc.example', subject: 'sub-cache', login: 'cache-owner' });
    await sqlRegistry.setProjectLimit(owner, 5);
    const created = await sqlRegistry.create({ subdomain: 'retire-me', owner });
    if (!created.ok) throw new Error('expected project creation');
    await sqlRegistry.setStatus(created.project.id, 'active');

    const cacheBinding = {};
    expect((await publicRegistryFor(db, cacheBinding, 'vps').bySubdomain('retire-me'))?.status).toBe('active');

    // Mark deleting in SQL: a fresh request still sees the short-TTL cached entry until invalidated.
    await sqlRegistry.setStatus(created.project.id, 'deleting');
    expect((await publicRegistryFor(db, cacheBinding, 'vps').bySubdomain('retire-me'))?.status).toBe('active');

    // Explicit invalidation clears the cached entry immediately for subsequent requests.
    invalidatePublicProjectRecord(cacheBinding, 'retire-me', 'vps');
    expect((await publicRegistryFor(db, cacheBinding, 'vps').bySubdomain('retire-me'))?.status).toBe('deleting');
  });
});
