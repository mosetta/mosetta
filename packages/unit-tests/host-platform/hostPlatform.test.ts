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
} from '../../host-platform/src/host-platform';
import { MemoryRegistry } from '../../tenancy/src/memory';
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
      id: '_ns_assistant_t_distribution_n_assistant_v_1_0_0',
      reference: { namespace: 'assistant', name: 'assistant', type: 'distribution', version: '1.0.0' },
      permissions: [
        { name: 'assistant.use', target: 'resource', title: 'Use assistants', about: 'Ask assistants to help' },
      ],
    };
    const storeFetch: typeof fetch = () => Promise.resolve(Response.json([distribution]));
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
    expect(snapshot.operations.some((op) => op.name === 'assistant.use')).toBe(true);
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
});
