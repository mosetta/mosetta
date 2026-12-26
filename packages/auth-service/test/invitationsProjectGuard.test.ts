import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessKeyRepository, AccessPassPolicy, CurrentProjectAccessCache } from '@mosetta/identity';
import {
  ProjectAuthorizationHttp,
  ProjectAuthorizationHttpClient,
} from '@mosetta/host-platform';
import { portableProjectAuthorizationSourceOf } from '@mosetta/host-platform/wiring';
import { SqlProjectResourceCatalogues, SqlRegistry } from '@mosetta/tenancy';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import {
  AuthServiceHttp,
  MemoryBrowserSessionStore,
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
} from '../src/auth-service';

const ISSUER = 'https://auth.example.test';
const AUDIENCE = 'mosetta:test';
const INTERNAL_SECRET = 'test-internal-secret-invitations-guard';
const MISSING_PROJECT_ID = '00000000-0000-0000-0000-000000000000';
const SOURCE_KEY = 'a'.repeat(64);

const openDatabases: ReturnType<typeof migrated>[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  for (const raw of openDatabases.splice(0)) raw.close();
  for (const server of openServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startCatalogServer(): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: 1, palettes: {} }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  openServers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port for catalog test server');
  return `http://127.0.0.1:${address.port}/`;
}

async function createInvitationFixture() {
  const raw = migrated();
  openDatabases.push(raw);
  const db = d1Like(raw);
  const registry = new SqlRegistry(db);
  const catalogues = new SqlProjectResourceCatalogues(db);

  const alice = await registry.signIn({ issuer: 'https://oidc.example', subject: 'sub-alice', login: 'alice' });
  const bob = await registry.signIn({ issuer: 'https://oidc.example', subject: 'sub-bob', login: 'bob' });
  await registry.setProjectLimit(alice, 5);
  await registry.setProjectLimit(bob, 5);

  async function makeProject(subdomain: string, owner: typeof alice, options: {
    readonly ready?: boolean;
    readonly bindKey?: boolean;
  } = {}) {
    const created = await registry.create({ subdomain, owner });
    if (!created.ok) throw new Error(`Failed to create ${subdomain}`);
    const id = created.project.id;
    if (options.ready !== false) {
      await registry.setStatus(id, 'active');
      raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(id);
    }
    if (options.bindKey !== false) {
      const source = await catalogues.source(id);
      await catalogues.bindSource(id, source.sourceGeneration, SOURCE_KEY);
    }
    return created.project;
  }

  const ownProject = await makeProject('own-site', alice);
  const foreignProject = await makeProject('foreign-site', bob);
  const unreadyProject = await makeProject('unready-site', alice, { ready: false });
  const unboundProject = await makeProject('unbound-site', alice, { bindKey: false });

  const catalogBaseUrl = await startCatalogServer();
  const portableAuthz = portableProjectAuthorizationSourceOf({
    database: () => db,
    platform: () => ({
      registry,
      storeTemplate: [
        { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: catalogBaseUrl } },
      ],
      projectsDomain: 'mosetta.test',
      platformDomain: 'mosetta.test',
      cabinetOrigin: 'https://platform.mosetta.test',
    }),
  });
  const mutationSnapshotSpy = vi.fn((personId: string, projectId: string) => portableAuthz.mutationSnapshot!(personId, projectId));
  const projectAuthHttp = new ProjectAuthorizationHttp({
    snapshot: (personId, projectId, fresh) => portableAuthz.snapshot(personId, projectId, fresh),
    mutationSnapshot: mutationSnapshotSpy,
    consentTemplates: (personId, resource) => portableAuthz.consentTemplates(personId, resource),
    browserOrigin: (origin, projectId) => portableAuthz.browserOrigin(origin, projectId),
  }, INTERNAL_SECRET);
  const binding = new ProjectAuthorizationHttpClient({
    baseUrl: 'https://platform.internal',
    secret: INTERNAL_SECRET,
    fetch: { fetch: async (request) => (await projectAuthHttp.handle(request)) ?? new Response(null, { status: 404 }) },
  });

  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateKey = { ...await crypto.subtle.exportKey('jwk', generated.privateKey), kid: 'inv-k1' };
  const config = {
    db,
    binding,
    keys: new AccessKeyRepository({ keys: [privateKey] }, 'inv-k1'),
    policy: new AccessPassPolicy({ issuer: ISSUER, audience: AUDIENCE }),
    cache: new CurrentProjectAccessCache(null, Date.now, 0),
    ttlMs: 0,
  };
  const runtimeOf = () => createIdentityRuntime(config);
  const sessions = new MemoryBrowserSessionStore(runtimeOf, () => ISSUER);
  const server = new AuthServiceHttp({
    origin: ISSUER,
    internalSecret: INTERNAL_SECRET,
    runtime: runtimeOf,
    sessions: () => sessions,
    invitations: (token) => createInvitationRuntime(config, token, 60_000),
    signInConfig: (current) => createSignInConfig(config, current, {
      issuer: 'https://idp.example',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      cabinetOrigin: 'https://platform.mosetta.test',
      sessions,
    }),
  });

  const sessionPass = await runtimeOf().manager.open({
    personId: alice.id,
    kind: 'session',
    label: 'Browser session',
  });
  const programPass = await runtimeOf().manager.open({
    personId: alice.id,
    kind: 'program',
    label: 'Scoped program token',
    grant: {
      id: 'grant-own-only',
      ceiling: [
        { projectId: ownProject.id, permission: 'content.read', scopeId: 'common' },
        { projectId: ownProject.id, permission: 'content.edit', scopeId: 'common' },
        { projectId: ownProject.id, permission: 'content.publish', scopeId: 'common' },
        { projectId: ownProject.id, permission: 'content.delete', scopeId: 'common' },
        { projectId: ownProject.id, permission: 'resource.move', scopeId: 'common' },
        { projectId: ownProject.id, permission: 'roles.assign', scopeId: 'common' },
        { projectId: ownProject.id, permission: 'roles.manage', scopeId: 'common' },
        { projectId: ownProject.id, permission: 'scopes.manage', scopeId: 'common' },
        { projectId: ownProject.id, permission: 'scopes.create', scopeId: '*' },
        { projectId: ownProject.id, permission: 'code.edit', scopeId: '*' },
        { projectId: ownProject.id, permission: 'code.release', scopeId: '*' },
        { projectId: ownProject.id, permission: 'services.manage', scopeId: '*' },
        { projectId: ownProject.id, permission: 'secrets.manage', scopeId: '*' },
        { projectId: ownProject.id, permission: 'palettes.manage', scopeId: '*' },
        { projectId: ownProject.id, permission: 'site.remove', scopeId: '*' },
      ],
    },
  });

  const getInvitations = (token: string, projectId: string) => server.handle(
    new Request(`${ISSUER}/v1/invitations?projectId=${encodeURIComponent(projectId)}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );

  const postInvitations = (token: string, projectId: string, body: unknown) => server.handle(
    new Request(`${ISSUER}/v1/invitations?projectId=${encodeURIComponent(projectId)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

  return {
    raw,
    registry,
    alice,
    ownProject,
    foreignProject,
    unreadyProject,
    unboundProject,
    runtimeOf,
    sessionToken: sessionPass.accessToken,
    programToken: programPass.accessToken,
    programSessionId: programPass.sessionId,
    mutationSnapshotSpy,
    getInvitations,
    postInvitations,
  };
}

describe('/v1/invitations project existence and grant ceiling guards (PM-0138)', () => {
  it('rejects uncovered foreign and nonexistent projectIds with uniform 403 before calling mutationSnapshot', async () => {
    const f = await createInvitationFixture();

    // Control: own active project succeeds with 200.
    const ownRes = await f.getInvitations(f.programToken, f.ownProject.id);
    expect(ownRes.status).toBe(200);
    expect(f.mutationSnapshotSpy).toHaveBeenCalledTimes(1);
    f.mutationSnapshotSpy.mockClear();

    // Foreign active project, nonexistent UUID, and POST list/create all fail closed with 403 and 0 mutationSnapshot calls.
    for (const targetProjectId of [f.foreignProject.id, MISSING_PROJECT_ID]) {
      const getRes = await f.getInvitations(f.programToken, targetProjectId);
      expect(getRes.status).toBe(403);
      expect(await getRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

      const postListRes = await f.postInvitations(f.programToken, targetProjectId, { do: 'list' });
      expect(postListRes.status).toBe(403);
      expect(await postListRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

      const postCreateRes = await f.postInvitations(f.programToken, targetProjectId, {
        do: 'create',
        revision: 1,
        roleIds: ['owner'],
      });
      expect(postCreateRes.status).toBe(403);
      expect(await postCreateRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }
    expect(f.mutationSnapshotSpy).toHaveBeenCalledTimes(0);

    // Delegated token scoped to ownProject also rejects uncovered projectIds before mutationSnapshot.
    const delegated = await f.runtimeOf().delegation.issue(f.sessionToken, {
      via: 'service:test',
      projects: [{ projectId: f.ownProject.id }],
    });
    const delegatedMissing = await f.getInvitations(delegated.accessToken, MISSING_PROJECT_ID);
    expect(delegatedMissing.status).toBe(403);
    expect(await delegatedMissing.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(f.mutationSnapshotSpy).toHaveBeenCalledTimes(0);
  });

  it('returns 403 instead of 503 when an active token targets a retired, nonexistent, or unready project', async () => {
    const f = await createInvitationFixture();

    // Browser session token (no grant ceiling) gets uniform 403 for foreign, nonexistent, and unready projects.
    for (const targetProjectId of [f.foreignProject.id, MISSING_PROJECT_ID, f.unreadyProject.id]) {
      const res = await f.getInvitations(f.sessionToken, targetProjectId);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }

    // Retiring/deleting a project covered by an active program token returns 403 (never 503).
    await f.registry.setStatus(f.ownProject.id, 'deleting');
    const retiredProgramGet = await f.getInvitations(f.programToken, f.ownProject.id);
    expect(retiredProgramGet.status).toBe(403);
    expect(await retiredProgramGet.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

    const retiredProgramPost = await f.postInvitations(f.programToken, f.ownProject.id, { do: 'list' });
    expect(retiredProgramPost.status).toBe(403);
    expect(await retiredProgramPost.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

    const retiredSessionGet = await f.getInvitations(f.sessionToken, f.ownProject.id);
    expect(retiredSessionGet.status).toBe(403);
    expect(await retiredSessionGet.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('preserves 400 INVALID_REQUEST, 401 INVALID_PASS, and 503 IDENTITY_UNAVAILABLE for genuine infra gaps', async () => {
    const f = await createInvitationFixture();

    // Empty or syntactically invalid projectId still returns 400 INVALID_REQUEST.
    expect((await f.getInvitations(f.programToken, '')).status).toBe(400);
    expect((await f.getInvitations(f.programToken, 'bad!id')).status).toBe(400);

    // Revoked program token still returns 401 INVALID_PASS even for a nonexistent projectId.
    await f.runtimeOf().manager.revoke(f.programSessionId, f.alice.id);
    const revokedRes = await f.getInvitations(f.programToken, MISSING_PROJECT_ID);
    expect(revokedRes.status).toBe(401);
    expect(await revokedRes.json()).toMatchObject({ error: { code: 'INVALID_PASS' } });

    // An active, ready project whose source_key is missing still surfaces genuine 503 IDENTITY_UNAVAILABLE.
    const unboundRes = await f.getInvitations(f.sessionToken, f.unboundProject.id);
    expect(unboundRes.status).toBe(503);
    expect(await unboundRes.json()).toMatchObject({ error: { code: 'IDENTITY_UNAVAILABLE' } });
  });
});
