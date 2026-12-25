import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CurrentIdentity } from '@mosetta/identity';
import type { IAccessProof } from '@mosetta/identity';
import { PLATFORM_CONTROL_ORIGIN } from '@mosetta/server-action/server';
import type { IStoreConnector } from '@mosetta/stores';
import { REGISTRY_MIGRATIONS, SqlIdentitySessions, SqlProjectResourceCatalogues, SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { PlatformActor } from '../src/authorities/platform/platformActor';
import { PlatformControl } from '../src/authorities/platform/platformControl';
import type { IPlatformControlRuntime } from '../src/authorities/platform/platformControl';
import { MaterializedProjectAuthorization } from '../src/authorities/resourceAuthority';
import { createProjectAccessBatcher } from '../src/orchestrators/platformProjectBatcher';
import { ProjectPermissionCatalogues, ProjectPermissionsUnavailable } from '../src/permissions/projectPermissions';

const HEX64 = 'c'.repeat(64);
const openDbs: DatabaseSync[] = [];

function sqliteAdapter(db: DatabaseSync): ISqlDatabase {
  return {
    prepare(sql: string) {
      const bound = (params: unknown[]): ReturnType<ISqlDatabase['prepare']> => ({
        bind: (...next: unknown[]) => bound(next),
        first: <T = Record<string, unknown>>() => Promise.resolve((db.prepare(sql).get(...(params as never[])) as T | undefined) ?? null),
        all: <T = Record<string, unknown>>() => Promise.resolve({ results: db.prepare(sql).all(...(params as never[])) as T[] }),
        run: () => Promise.resolve({ meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes ?? 0) } }),
      });
      return bound([]);
    },
    batch: () => Promise.resolve([]),
  };
}

function createAccountFixture() {
  const db = new DatabaseSync(':memory:');
  openDbs.push(db);
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of REGISTRY_MIGRATIONS) db.exec(m.sql);
  const nowSec = Math.floor(Date.now() / 1000);
  db.exec(`
    INSERT INTO users (id, via, login, created_at) VALUES ('u-1', 'oidc', 'alice', '2026-12-25T00:00:00Z');
    INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES ('u-1', 'oidc', 'sub-1', 'alice', '2026-12-25T00:00:00Z');
    INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at)
      VALUES ('s-1', 'u-1', 'session', NULL, 'web', ${nowSec - 60}, ${nowSec + 3600}, NULL);
  `);

  const addProject = (id: string, subdomain: string): void => {
    db.exec(`
      INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready)
        VALUES ('${id}', '${subdomain}', 'active', 'shared', 'projects/${id}/', '2026-12-25T00:00:00Z', '${subdomain}', 1);
      INSERT INTO project_access_versions (project_id, revision) VALUES ('${id}', 1);
      UPDATE project_resource_catalogues SET source_key = '${HEX64}' WHERE project_id = '${id}';
      INSERT INTO project_roles (project_id, id, title, allowances, includes)
        VALUES ('${id}', 'owner', 'Owner', '[{"permission":"*","scopeId":"*"}]', '[]');
      INSERT INTO grants (project_id, user_id, role_id) VALUES ('${id}', 'u-1', 'owner');
    `);
  };

  addProject('p-cab', 'platform');
  addProject('p-ok', 'good');
  addProject('p-template', 'template');
  addProject('p-broken', 'broken');

  const proof: IAccessProof = {
    issuer: 'https://auth.test',
    audience: 'mosetta',
    kind: 'session',
    personId: 'u-1',
    sessionId: 's-1',
    tokenId: 't-1',
    via: ['oidc'],
    issuedAt: nowSec - 30,
    expiresAt: nowSec + 3600,
  };
  const sql = sqliteAdapter(db);
  const sessions = new SqlIdentitySessions(sql);
  const currentIdentity = new CurrentIdentity(sessions, sessions);
  const identity = () => Promise.resolve({ proof, person: { id: 'u-1', via: 'oidc', login: 'alice' } });
  const actor = { checkpoint: () => undefined } as unknown as PlatformActor;
  return { db, sql, proof, currentIdentity, identity, actor };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openDbs.length) openDbs.pop()?.close();
});

describe('PM-0127: permission catalogue observability, SQL warm-up, and POST /account resilience', () => {
  it('logs structured root cause (host, sanitized URL, HTTP status, reason) without leaking query secrets', async () => {
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      if (typeof line === 'string' && line.startsWith('{')) warnings.push(JSON.parse(line) as Record<string, unknown>);
    });

    const primary503: IStoreConnector = {
      name: 'pub', store: 'public-code', intent: 'read',
      connector: { transport: 'web', url: 'https://code.stage.test/projects/platform/' },
    };
    const failing503 = new ProjectPermissionCatalogues(() => Promise.resolve(new Response('down', { status: 503 })), Date.now, 0);
    await expect(failing503.snapshot([primary503], [], true)).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);
    expect(warnings.at(-1)).toMatchObject({
      event: 'permissions.catalogue.error',
      host: 'host',
      kind: 'public-code',
      url: 'https://code.stage.test/projects/platform/index.json',
      status: 503,
      reason: 'index-http-error',
    });

    const failing404 = new ProjectPermissionCatalogues(() => Promise.resolve(new Response(null, { status: 404 })), Date.now, 0);
    await expect(failing404.snapshot([primary503], [], true)).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);
    expect(warnings.at(-1)).toMatchObject({
      event: 'permissions.catalogue.error',
      host: 'host',
      status: 404,
      reason: 'missing-index',
    });

    const netErr = new ProjectPermissionCatalogues(() => Promise.reject(new TypeError('socket hang up')), Date.now, 0);
    await expect(netErr.snapshot([primary503], [], true)).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);
    expect(warnings.at(-1)).toMatchObject({
      event: 'permissions.catalogue.error',
      host: 'host',
      reason: 'fetch-error',
      error: { name: 'TypeError', message: 'socket hang up' },
    });

    // Empty hosts and missing public-code store both log clear diagnostics.
    await expect(failing503.snapshot([], [], true)).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);
    expect(warnings.at(-1)).toMatchObject({ event: 'permissions.catalogue.error', reason: 'no-code-hosts' });

    const privateOnly: IStoreConnector = {
      name: 'priv', store: 'private-code', intent: 'read',
      connector: { transport: 'web', url: 'https://code.stage.test/projects/platform/' },
    };
    await expect(failing503.snapshot([privateOnly], [], true)).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);
    expect(warnings).toContainEqual(expect.objectContaining({
      event: 'permissions.catalogue.error',
      host: 'host',
      kind: 'public-code',
      reason: 'missing-store',
    }));

    // Non-ProjectPermissionsUnavailable error inside snapshot (e.g. validator crash) logs snapshot-error.
    const okReader = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} }, { headers: { etag: '"v1"' } })), Date.now, 10_000);
    await okReader.snapshot([primary503], [], true);
    await expect(okReader.snapshot([primary503], [], true, undefined, () => Promise.reject(new Error('validator down')))).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);
    expect(warnings.at(-1)).toMatchObject({
      event: 'permissions.catalogue.error',
      reason: 'snapshot-error',
      error: { message: 'validator down' },
    });
  });

  it('retries once on transient 503, warms project_resource_catalogues.operations_json in SQL, and avoids repeated HTTP fetches', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, sql, currentIdentity, identity, actor } = createAccountFixture();

    let templateAttempts = 0;
    let totalFetches = 0;
    const fetchImpl: typeof fetch = (input) => {
      totalFetches += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://code.test/projects/template/index.json') {
        templateAttempts += 1;
        if (templateAttempts === 1) return Promise.resolve(new Response('transient', { status: 503 }));
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      return Promise.resolve(Response.json({ version: 1, palettes: {} }));
    };

    const providers = (project: IProjectRecord): IStoreConnector[] => [
      { name: 'platform', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/projects/platform/' } },
      { name: 'own', source: project.subdomain, store: 'public-code', intent: 'read', connector: { transport: 'web', url: `https://code.test/projects/${project.subdomain}/` } },
    ];

    // Confirm operations_json starts NULL in SQLite for both projects.
    expect(db.prepare('SELECT operations_json FROM project_resource_catalogues WHERE project_id = ?').get('p-ok')).toEqual({ operations_json: null });
    expect(db.prepare('SELECT operations_json FROM project_resource_catalogues WHERE project_id = ?').get('p-template')).toEqual({ operations_json: null });

    const permissions = new ProjectPermissionCatalogues(fetchImpl, Date.now, 10_000);
    const batch1 = createProjectAccessBatcher({ database: sql, ttlMs: 10_000, providers, permissions, actor, currentIdentity, identity });
    const [okCaller, tplCaller] = await Promise.all([batch1('p-ok'), batch1('p-template')]);
    expect(okCaller?.current.projectId).toBe('p-ok');
    expect(tplCaller?.current.projectId).toBe('p-template');
    expect(templateAttempts).toBe(2); // 1 transient 503 -> 1 retry -> 404 allowed on secondary

    // Both rows are now materialized in project_resource_catalogues!
    const okRow = db.prepare('SELECT operations_json FROM project_resource_catalogues WHERE project_id = ?').get('p-ok') as { operations_json: string | null };
    const tplRow = db.prepare('SELECT operations_json FROM project_resource_catalogues WHERE project_id = ?').get('p-template') as { operations_json: string | null };
    expect(okRow.operations_json).not.toBeNull();
    expect(tplRow.operations_json).not.toBeNull();

    // Even with a fresh ProjectPermissionCatalogues (simulating expired 10s RAM TTL), next batch makes 0 HTTP fetches!
    const fetchesBeforeSecondBatch = totalFetches;
    const coldPermissions = new ProjectPermissionCatalogues(fetchImpl, Date.now, 0);
    const batch2 = createProjectAccessBatcher({ database: sql, ttlMs: 10_000, providers, permissions: coldPermissions, actor, currentIdentity, identity });
    const [okAgain, tplAgain] = await Promise.all([batch2('p-ok'), batch2('p-template')]);
    expect(okAgain?.current.projectId).toBe('p-ok');
    expect(tplAgain?.current.projectId).toBe('p-template');
    expect(totalFetches).toBe(fetchesBeforeSecondBatch);

    // Changing disabled_distributions invalidates operations_json via trigger and triggers a fresh fetch.
    db.prepare('UPDATE projects SET disabled_distributions = ? WHERE id = ?').run('["@mosetta/blog-kit"]', 'p-ok');
    expect(db.prepare('SELECT operations_json FROM project_resource_catalogues WHERE project_id = ?').get('p-ok')).toEqual({ operations_json: null });
    const batch3 = createProjectAccessBatcher({ database: sql, ttlMs: 10_000, providers, permissions: coldPermissions, actor, currentIdentity, identity });
    expect((await batch3('p-ok'))?.current.projectId).toBe('p-ok');
    expect(totalFetches).toBeGreaterThan(fetchesBeforeSecondBatch);
  });

  it('keeps POST /account 200 when one project catalogue returns 503/404 next to healthy sites while keeping mutations fail-closed', async () => {
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      if (typeof line === 'string' && line.startsWith('{')) warnings.push(JSON.parse(line) as Record<string, unknown>);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { sql, currentIdentity, identity, actor } = createAccountFixture();
    let failAll = false;
    const fetchImpl: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (failAll) return Promise.resolve(new Response('all down', { status: 503 }));
      if (url === 'https://code.test/projects/broken/index.json') return Promise.resolve(new Response('broken', { status: 503 }));
      if (url === 'https://code.test/projects/template/index.json') return Promise.resolve(new Response(null, { status: 404 }));
      return Promise.resolve(Response.json({ version: 1, palettes: {} }));
    };

    const providers = (project: IProjectRecord): IStoreConnector[] => [
      { name: 'platform', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/projects/platform/' } },
      { name: 'own', source: project.subdomain, store: 'public-code', intent: 'read', connector: { transport: 'web', url: `https://code.test/projects/${project.subdomain}/` } },
    ];
    const permissions = new ProjectPermissionCatalogues(fetchImpl, Date.now, 10_000);
    const registry = new SqlRegistry(sql);

    const makeRuntime = (): IPlatformControlRuntime => ({
      hostProjectId: 'p-cab',
      cabinetProjectId: 'p-cab',
      provisioning: {
        registry,
        contentOf: () => ({
          list: () => Promise.resolve([]),
          get: () => Promise.resolve(new Response(null, { status: 404 })),
          put: () => Promise.resolve(new Response(null, { status: 200 })),
          delete: () => Promise.resolve(new Response(null, { status: 200 })),
        }),
        templateSubdomain: 'template',
        projectsDomain: 'mosetta.test',
        platformDomain: 'mosetta.test',
        distributions: () => Promise.resolve([]),
      },
      identity,
      project: createProjectAccessBatcher({ database: sql, ttlMs: 10_000, providers, permissions, actor, currentIdentity, identity }),
    });

    // 1. POST /account succeeds (200) showing healthy sites + template (404 secondary), omitting only `broken` (503).
    const accountRes = await new PlatformControl(makeRuntime()).fetch(new Request(`${PLATFORM_CONTROL_ORIGIN}/account`, { method: 'POST', body: '{}' }));
    expect(accountRes.status).toBe(200);
    const body = await accountRes.json() as { projects: { subdomain: string }[] };
    expect(body.projects.map((p) => p.subdomain).sort()).toEqual(['good', 'platform', 'template']);
    expect(warnings.some((w) => w.event === 'platform.account.project_permissions_unavailable' && w.subdomain === 'broken')).toBe(true);

    // 2. Fail-closed guarantee on `broken` itself: mutation authorization & /remove still fail with 503.
    const mutationAuth = new MaterializedProjectAuthorization(
      new SqlProjectResourceCatalogues(sql), registry, HEX64, providers, permissions,
    );
    await expect(mutationAuth.read('u-1', 'p-broken', true)).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);

    const removeRes = await new PlatformControl(makeRuntime()).fetch(new Request(`${PLATFORM_CONTROL_ORIGIN}/remove`, {
      method: 'POST',
      body: JSON.stringify({ id: 'p-broken', confirm: 'broken' }),
    }));
    expect(removeRes.status).toBe(503);

    // 3. If ALL projects fail with ProjectPermissionsUnavailable (e.g. CDN completely down), POST /account fails with 503 instead of empty list.
    const allDownRuntime: IPlatformControlRuntime = {
      ...makeRuntime(),
      project: () => Promise.reject(new ProjectPermissionsUnavailable()),
    };
    failAll = true;
    const allDownRes = await new PlatformControl(allDownRuntime).fetch(new Request(`${PLATFORM_CONTROL_ORIGIN}/account`, { method: 'POST', body: '{}' }));
    expect(allDownRes.status).toBe(503);
  });
});
