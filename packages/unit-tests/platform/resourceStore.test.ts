import { AccessPolicy } from '../../identity/src/authorization/policy';
import { TraceIdGenerator } from '@mosetta/telemetry-core';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { withReadTimings } from '../../host-platform/src/authorities/resourceReadTiming';
import type { IListTrace } from '../../host-platform/src/bridges/internalProps';
import { issuePreview, openPreview, previewFetch } from '../../host-platform/src/authorities';
import { signViewGrant, verifyViewGrant, signSession } from '../../host-platform/src/tokens/tokens';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IdentitySessionManager } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlRegistry } from '../../tenancy/src/sql';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/sql';
import { SqlIdentitySessions } from '../../tenancy/src/identity/sqlSessions';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlContentManifest } from '../../tenancy/src/resources/sqlContentManifest';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { SqlResourceReadGuard } from '../../tenancy/src/resources/sqlReadGuard';
import { contentBlobOf, MANIFEST_PATH } from '../../content/src/manifest';
import { rootsEntryOf } from '../../content/src/roots';
import { MaterializedProjectAuthorization } from '../../host-platform/src/authorities';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import { FixedCredentialStoreReadAuthority, publicResourceStoreCapability, ResourceStoreCapability, SourcePinnedStoreCapability } from '../../host-platform/src/authorities';
import { captureResourceRead, resourceReadFetch } from '../../host-platform/src/authorities';
import type { IResourceStorePrimary, ISourcePinnedStoreAssets } from '../../host-platform/src/authorities';
import { CapabilityError, tileHostOf } from '../../stores/src/stores';
import type { ICapabilityGrant, IStoreConnector } from '../../stores/src/stores';
import { sriOf } from '../../server/src/factory/shared';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';

const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  for (const db of databases.splice(0)) {
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    db.close();
  }
});

function sqlOf(db: DatabaseSync): ISqlDatabase {
  const statement = (sql: string, values: unknown[] = []): ISqlStatement & { sync(): { meta: { changes: number } } } => ({
    bind: (...next) => statement(sql, next),
    first: <T>() => Promise.resolve((db.prepare(sql).get(...values as never[]) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values as never[]) as T[] }),
    run: () => Promise.resolve({ meta: { changes: Number(db.prepare(sql).run(...values as never[]).changes) } }),
    sync: () => ({ meta: { changes: Number(db.prepare(sql).run(...values as never[]).changes) } }),
  });
  return { prepare: (sql) => statement(sql), batch: (statements) => {
    db.exec('BEGIN');
    try {
      const results = statements.map((one) => (one as ReturnType<typeof statement>).sync()); db.exec('COMMIT'); return Promise.resolve(results);
    } catch (error) {
      db.exec('ROLLBACK'); return Promise.reject(error instanceof Error ? error : new Error('Primary transaction failed'));
    }
  } };
}

const COMMON_META = 'pages/article/page.json';
const COMMON_DRAFT = 'pages/article/drafts/d-000001.json';
const BLOG_DRAFT = 'pages/hidden/drafts/d-000001.json';

/** Real primary SQLite ownership/roles/session/grants plus signed ES256 original passes. */
async function fixture(ttl = 10_000, catalogueDelayMs = 0) {
  const db = new DatabaseSync(':memory:'); databases.push(db); db.exec('PRAGMA foreign_keys = ON');
  for (const migration of REGISTRY_MIGRATIONS) db.exec(migration.sql);
  const sql = sqlOf(db);
  const registry = new SqlRegistry(sql);
  const person = await registry.signIn({ issuer: 'https://oidc.test', subject: 'verified', login: 'Owner' });
  await registry.setProjectLimit(person, 10);
  const made = await registry.create({ subdomain: 'resource-store', owner: person, status: 'active' });
  if (!made.ok) throw new Error(made.message);
  const projectId = made.project.id;
  const blog = await registry.createScope(projectId, { title: 'Blog' });
  if (!blog.ok) throw new Error(blog.code);
  const ownership = new SqlResourceOwnership(sql);
  const manifests = new SqlContentManifest(sql);
  const commonDraftDoc = { seq: 1, content: 'Common private' };
  const blogDraftDoc = { seq: 1, content: 'Blog private' };
  const articleV1Doc = { content: 'Public article' };
  const prefabV1Doc = { content: 'Published prefab' };
  const commonDraftBlob = contentBlobOf(commonDraftDoc);
  const blogDraftBlob = contentBlobOf(blogDraftDoc);
  const articleV1Blob = contentBlobOf(articleV1Doc);
  const prefabV1Blob = contentBlobOf(prefabV1Doc);
  await ownership.seed([
    { projectId, resourceId: 'resource-😀', incarnation: 'incarnation-common', kind: 'pages', lookupKey: 'pages/article', scopeId: 'common', accessVersion: 1 },
    { projectId, resourceId: 'resource-blog', incarnation: 'incarnation-blog', kind: 'pages', lookupKey: 'pages/hidden', scopeId: blog.scope.id, accessVersion: 1 },
    { projectId, resourceId: 'prefab-card', incarnation: 'incarnation-card', kind: 'prefabs', lookupKey: 'prefabs/card', scopeId: 'common', accessVersion: 1 },
    { projectId, resourceId: 'legacy-kind', incarnation: 'incarnation-legacy', kind: 'page', lookupKey: 'pages/legacy', scopeId: 'common', accessVersion: 1 },
  ]);
  const nowMs = Date.now();
  db.prepare('INSERT INTO project_content_heads (project_id,revision,generation,config_json,synced_revision,updated_at_ms) VALUES (?,1,?,?,1,?)')
    .run(projectId, 'gen-1', JSON.stringify({ namespace: 'resource-store' }), nowMs);
  db.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev,locked,type,deleted) VALUES (?,?,?,?,?,?,?,?,0)')
    .run(projectId, 'resource-😀', 'pages', 'article', 1, 2, 0, null);
  db.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev,locked,type,deleted) VALUES (?,?,?,?,?,?,?,?,0)')
    .run(projectId, 'resource-blog', 'pages', 'hidden', null, 1, 0, null);
  db.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev,locked,type,deleted) VALUES (?,?,?,?,?,?,?,?,0)')
    .run(projectId, 'prefab-card', 'prefabs', 'card', 1, 2, 0, 'unit');
  db.prepare('INSERT INTO project_content_versions (project_id,resource_id,rev,status,blob_key,blob_sha256,pattern,roots_entry_json,created_at_ms) VALUES (?,?,1,\'published\',?,?,?,?,?)')
    .run(projectId, 'resource-😀', articleV1Blob.key, articleV1Blob.sha256, '/article', JSON.stringify(rootsEntryOf('pages', articleV1Doc)), nowMs);
  db.prepare('INSERT INTO project_content_versions (project_id,resource_id,rev,status,blob_key,blob_sha256,pattern,roots_entry_json,created_at_ms) VALUES (?,?,1,\'published\',?,?,NULL,?,?)')
    .run(projectId, 'prefab-card', prefabV1Blob.key, prefabV1Blob.sha256, JSON.stringify(rootsEntryOf('prefabs', prefabV1Doc)), nowMs);
  db.prepare('INSERT INTO project_content_drafts (project_id,resource_id,draft_id,seq,base_rev,blob_key,blob_sha256,pattern,updated_at_ms) VALUES (?,?,?,1,1,?,?,?,?)')
    .run(projectId, 'resource-😀', 'd-000001', commonDraftBlob.key, commonDraftBlob.sha256, '/article', nowMs);
  db.prepare('INSERT INTO project_content_drafts (project_id,resource_id,draft_id,seq,base_rev,blob_key,blob_sha256,pattern,updated_at_ms) VALUES (?,?,?,1,NULL,?,?,?,?)')
    .run(projectId, 'resource-blog', 'd-000001', blogDraftBlob.key, blogDraftBlob.sha256, '/hidden', nowMs);
  const seededManifest = await manifests.buildManifest(projectId);
  const catalogue = new SqlProjectResourceCatalogues(sql);
  const sourceKey = 'c'.repeat(64);
  await catalogue.bindSource(projectId, (await catalogue.source(projectId)).sourceGeneration, sourceKey);
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'resource-store' }] }, 'resource-store');
  const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:resource-store' });
  const verifier = new AccessPassVerifier(policy, keys);
  const sessions = new SqlIdentitySessions(sql);
  const manager = new IdentitySessionManager(policy, keys, sessions);
  const program = await manager.open({ personId: person.id, kind: 'program', label: 'Common read only', grant: { id: crypto.randomUUID(),
    ceiling: [{ projectId, permission: 'content.read', scopeId: 'common' }] } });
  const session = await manager.open({ personId: person.id, kind: 'session', label: 'Owner mutation fixture' });
  let sourceReads = 0;
  let outage = false;
  const permissions = new ProjectPermissionCatalogues(async () => {
    sourceReads += 1;
    if (catalogueDelayMs > 0) await new Promise(resolve => setTimeout(resolve, catalogueDelayMs));
    if (outage) throw new Error('Source unavailable');
    return Response.json({ version: 1, palettes: {} });
  });
  const codeProviders: IStoreConnector[] = [{ name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } }];
  const source = new MaterializedProjectAuthorization(catalogue, registry, sourceKey, () => codeProviders, permissions);
  const current = new CurrentProjectAccess(sessions, sessions, source, Date.now, ttl);
  const primary = new SqlResourceReadGuard(sql);
  const provider: IStoreConnector = { name: 'project-content', store: 'content', intent: 'read-write', connector: {
    transport: 's3', endpoint: 'https://r2.test/', bucket: 'content', prefix: 'project/',
    credentials: { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' },
  } };
  const grant: ICapabilityGrant = { provider, mode: 'read-write' };
  const objects = new Map<string, string>([
    [MANIFEST_PATH, JSON.stringify(seededManifest)],
    [commonDraftBlob.key, commonDraftBlob.json],
    [blogDraftBlob.key, blogDraftBlob.json],
    [articleV1Blob.key, articleV1Blob.json],
    [prefabV1Blob.key, prefabV1Blob.json],
    ['pages/unknown/page.json', '{"scopeId":"common","accessVersion":1}'], ['pages/legacy/page.json', '{"scopeId":"common","accessVersion":1}'],
    ['notes.json', '{"text":"private"}'], ['__mosetta_mutations__/operation/plan.json', '{"private":"bytes"}'],
  ]);
  const requests: Request[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const request = new Request(input, init); requests.push(request);
    const url = new URL(request.url);
    if (url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const Contents = [...objects].filter(([key]) => ('project/' + key).startsWith(prefix)).map(([key, value]) => ({ Key: 'project/' + key, Size: value.length, ETag: 'etag-' + key }));
      return Promise.resolve(Response.json({ Contents }));
    }
    const key = url.pathname.split('/').slice(3).map(decodeURIComponent).join('/');
    const value = objects.get(key);
    if (value === undefined) return Promise.resolve(new Response(null, { status: 404 }));
    if (request.headers.get('if-none-match') === 'etag-' + key) return Promise.resolve(new Response(null, { status: 304, headers: { etag: 'etag-' + key } }));
    return Promise.resolve(new Response(value, { headers: { etag: 'etag-' + key } }));
  };
  const capability = async (ports: IResourceStorePrimary = primary, token = program.accessToken) => {
    const authority = await FixedCredentialStoreReadAuthority.bind(projectId, token, verifier, current, ports, new CurrentIdentity(sessions, sessions));
    return new ResourceStoreCapability(grant, authority, ports, fetchImpl, manifests);
  };
  const mutate = (operation: 'move' | 'delete') => Promise.resolve({
    complete: () => {
      if (operation === 'move') {
        db.prepare('UPDATE resource_ownership SET scope_id = ?, access_version = access_version + 1 WHERE project_id = ? AND resource_id = ?')
          .run(blog.scope.id, projectId, 'resource-😀');
      } else {
        db.prepare('UPDATE project_content_entities SET deleted = 1 WHERE project_id = ? AND resource_id = ?')
          .run(projectId, 'resource-😀');
        db.prepare('UPDATE resource_ownership SET scope_id = NULL, state = \'tombstone\', access_version = access_version + 1 WHERE project_id = ? AND resource_id = ?')
          .run(projectId, 'resource-😀');
      }
      return Promise.resolve(true);
    },
  });
  return { db, sql, registry, projectId, person, blog, ownership, manifests, commonDraftBlob, blogDraftBlob, articleV1Blob, prefabV1Blob, catalogue, sourceKey, current, sessions, verifier, program, session, primary, grant, fetchImpl,
    runtimeConfig: { database: sql, ttlMs: ttl, verifier, providers: () => [provider, ...codeProviders], permissions },
    requests, capability, mutate, sourceReads: () => sourceReads, outage: () => {
      outage = true;
    } };
}

function withPrimary(primary: SqlResourceReadGuard, fields: Partial<IResourceStorePrimary>): IResourceStorePrimary {
  return { lookup: (project, kind, key) => primary.lookup(project, kind, key), list: (project, kind) => primary.list(project, kind),
    confirm: (ownership, check) => primary.confirm(ownership, check), ...fields };
}

describe('action-private resource store reads', () => {
  it('builds connectors once per source, rebuilding after a generation change and again for the read', async () => {
    const f = await fixture();
    const providers = vi.fn(f.runtimeConfig.providers);
    const config = { ...f.runtimeConfig, providers };
    const snapshot = config.permissions.snapshot.bind(config.permissions);
    vi.spyOn(config.permissions, 'snapshot').mockImplementationOnce(async (...args) => {
      const source = await f.catalogue.source(f.projectId);
      expect(await f.catalogue.invalidate(f.projectId, source.sourceGeneration)).toBe(true);
      return snapshot(...args);
    });
    const props = await captureResourceRead(config, f.projectId, f.program.accessToken);
    expect(providers).toHaveBeenCalledTimes(2);
    const response = await resourceReadFetch(config, props, new Request('https://managed-store.internal/get', {
      method: 'POST',
      body: JSON.stringify({ providerKey: tileHostOf(f.grant.provider), key: '_workbench/pages.json', etag: null }),
    }), f.fetchImpl);
    expect(response.status).toBe(200);
    expect(providers).toHaveBeenCalledTimes(3);
    await response.body?.cancel();
  });

  it('uses saved primary ownership and a finite signed program floor, synthesizing meta from SQLite with zero R2 meta fetches', async () => {
    const f = await fixture(); const cap = await f.capability();
    const response = await cap.get(COMMON_META);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.headers.get('x-mosetta-resource-target') ?? 'null')).toEqual({ resourceId: 'resource-😀', incarnation: 'incarnation-common', accessVersion: 1 });
    expect(/^[\x20-\x7e]*$/.test(response.headers.get('x-mosetta-resource-target') ?? '')).toBe(true);
    expect(await response.json()).toMatchObject({ accessVersion: 1, scopeId: 'common', live: 1, versions: { 1: 'published' } });
    expect((await cap.get(BLOG_DRAFT)).status).toBe(404);
    expect((await cap.get('pages/unknown/page.json')).status).toBe(404);
    expect((await cap.get('pages/legacy/page.json')).status).toBe(404);
    expect(f.requests).toHaveLength(0);
    expect((await cap.conditionalGet(COMMON_DRAFT, 'etag-' + f.commonDraftBlob.key)).status).toBe(304);
    expect((await cap.conditionalGet(BLOG_DRAFT, 'hidden-etag')).status).toBe(404);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].url).toContain(f.commonDraftBlob.key);
  });

  it('lists only authorized primary entities from SQLite with zero R2 list calls', async () => {
    const f = await fixture(); const cap = await f.capability();
    const listed = await cap.list('');
    expect(listed.map(({ key }) => key)).toEqual(expect.arrayContaining([COMMON_META, COMMON_DRAFT, 'prefabs/card/prefab.json']));
    expect(JSON.stringify(listed)).not.toContain('hidden');
    expect(listed.every((entry) => entry.target.accessVersion === 1)).toBe(true);
    expect(f.requests).toEqual([]);
    const published = await cap.list('pages/published/');
    expect(published.map(({ key }) => key)).toEqual(['pages/published/%2Farticle~article~1']);
  });

  it('bounds project-scoped list diagnostics and keeps SQL text, parameters and credentials private', async () => {
    const f = await fixture();
    const events: ITelemetryEvent[] = [];
    const sink = { emit: (batch: readonly ITelemetryEvent[]) => {
      events.push(...batch);
    } };
    const config = {
      ...f.runtimeConfig,
      primaryReadLease: true,
      withReadDatabase: <T>(work: (db: ISqlDatabase) => Promise<T>) => work(sqlOf(f.db)),
      telemetry: { sink },
    };
    const list = async (trace?: IListTrace) => {
      const props = await captureResourceRead(config, f.projectId, f.program.accessToken, trace);
      const response = await resourceReadFetch(config, props, new Request('https://managed-store.internal/get', {
        method: 'POST',
        body: JSON.stringify({ providerKey: tileHostOf(f.grant.provider), key: '_workbench/pages.json', etag: null }),
      }), f.fetchImpl);
      return response.json();
    };
    const context = { startedAt: Date.now(), host: 'shop.test', traceId: TraceIdGenerator.newTraceId() };
    const expected = await list();
    expect(await list({ ...context, traceId: 'invalid' })).toEqual(expected);
    expect(await list({ ...context, host: 'shop.test/?secret' })).toEqual(expected);
    expect(events).toEqual([]);
    expect(await list(context)).toEqual(expected);
    expect(events.map(event => event.attrs.phase)).toEqual(expect.arrayContaining([
      'bind.admission', 'read.admission', 'bind.permissions', 'bind.sql.catalogueCheck', 'bind.sql.source', 'bind.sql.session', 'bind.sql.roles',
      'read.permissions', 'read.sql.catalogueCheck', 'read.sql.list', 'read.sql.access',
    ]));
    expect(events.every(e => e.name === 'workbench.action.phase' && e.stage === 'action' && e.attrs.actionName === 'listPages'
      && e.traceId === context.traceId && e.projectId === f.projectId && e.durationMs >= 0 && Number(e.attrs.offsetMs) >= 0)).toBe(true);
    expect(events.filter(event => String(event.attrs.phase).endsWith('.permissions')).map(event => event.attrs))
      .toMatchObject([1, 2].map(() => ({ connection: 'leased', indexChecks: 1, notModified: 0 })));
    expect(JSON.stringify(events)).not.toMatch(/SELECT |UPDATE |fixture-secret|hidden|article|read only|resource-blog|identity_sessions/i);
    expect(JSON.stringify(events)).not.toContain(f.program.accessToken);
    expect(JSON.stringify(events)).not.toContain(f.person.id);
    events.length = 0;
    const blocked = { ...config, withReadDatabase: () => Promise.reject(new Error('queue full')) };
    await expect(captureResourceRead(blocked, f.projectId, f.program.accessToken, context)).rejects.toThrow('queue full');
    expect(events).toHaveLength(1);
    expect(events[0].attrs).toMatchObject({ phase: 'bind.admission', connection: 'rejected' });
    events.length = 0;
    await withReadTimings(config, { projectId: f.projectId, listTrace: context }, 'bind', async ({ database }) => {
      const query = database.prepare('SELECT ? AS value').bind('sensitive-value');
      expect((await query.first())?.value).toBe('sensitive-value');
      await database.batch([database.prepare('SELECT 1')]);
      await database.prepare('SELECT 1').run();
      for (let n = 0; n < 32; n++) await query.all();
    });
    expect(events).toHaveLength(24);
    expect(events[1].attrs.phase).toBe('bind.sql.batch');
    expect(JSON.stringify(events)).not.toContain('sensitive-value');
    vi.spyOn(sink, 'emit').mockImplementation(() => {
      throw new Error('sink unavailable');
    });
    expect(await list(context)).toEqual(expected);
    f.outage();
    await expect(list(context)).rejects.toMatchObject({ name: 'ProjectPermissionsUnavailable' });
  });

  it('requires an unchanged live primary catalogue and never extends its stored deadline on read', async () => {
    const f = await fixture();
    const primary = new SqlProjectResourceCatalogues(f.sql, true);
    const now = Date.now();
    const load = () => primary.source(f.projectId);
    const update = (source: Awaited<ReturnType<typeof load>>, time = now) => (
      primary.materialize(source, f.sourceKey, [], time, time + 60_000)
    );
    const first = await update(await load());
    const changes = () => f.db.prepare('SELECT total_changes() AS n').get()!.n;
    const before = changes();
    const repeated = await update(await load(), now + 100);
    expect(repeated.witness).toEqual(first.witness);
    expect(repeated.expiresAtMs).toBe(first.expiresAtMs);
    expect(changes()).toBe(before);
    const stale = await load();
    await expect(update(stale, now + 60_000)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    await expect(update(stale, now - 120_000)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    const changed = await primary.materialize(stale, f.sourceKey, [{ name: 'test.read', target: 'project' }], now, now + 60_000);
    expect(changed.witness.revision).toBe(first.witness.revision + 1);
    await expect(update(stale)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    const latest = await load();
    expect(await primary.invalidate(f.projectId, latest.sourceGeneration)).toBe(true);
    await expect(update(latest)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });

  it('refreshes a near-expiry witness and rejects a suspended project even with identical operations', async () => {
    const f = await fixture();
    const primary = new SqlProjectResourceCatalogues(f.sql, true);
    const now = Date.now();
    await primary.materialize(await primary.source(f.projectId), f.sourceKey, [], now, now + 10_000);
    const source = await primary.source(f.projectId);
    // A fast caller clock must not inherit an expiration earlier than half its requested lifetime.
    const ahead = await primary.materialize(source, f.sourceKey, [], now + 4_000, now + 20_000);
    expect(ahead.expiresAtMs).toBe(now + 20_000);
    const refresh = () => primary.materialize(source, f.sourceKey, [], now, now + 60_000);
    expect((await refresh()).expiresAtMs).toBe(now + 60_000);
    f.db.prepare('UPDATE projects SET status=? WHERE id=?').run('deleting', f.projectId);
    await expect(refresh()).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });

  it.each([false, true])('checks pending and uncertain catalogue releases with primary lease %s', async primaryReadLease => {
    const f = await fixture();
    const config = { ...f.runtimeConfig, primaryReadLease };
    const plans: string[] = [];
    const prepare = f.sql.prepare;
    vi.spyOn(f.sql, 'prepare').mockImplementation(sql => {
      if (sql.includes('json_each(i.intent) e') || sql.startsWith('UPDATE project_resource_catalogues') || sql.includes('FROM project_resource_catalogues c JOIN projects p')) {
        const args = Array.from(sql.matchAll(/\?/g), () => null);
        const rows = f.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
        plans.push(rows.map(row => row.detail).join(' '));
      }
      return prepare(sql);
    });
    const list = async () => {
      const props = await captureResourceRead(config, f.projectId, f.session.accessToken);
      const response = await resourceReadFetch(config, props, new Request('https://managed-store.internal/get', {
        method: 'POST', body: JSON.stringify({ providerKey: tileHostOf(f.grant.provider), key: '_workbench/pages.json', etag: null }),
      }), f.fetchImpl);
      return response.json();
    };
    const before = await list();
    expect(plans.length).toBeGreaterThanOrEqual(3);
    for (const plan of plans) expect(plan).toContain('project_io_catalogue_pending');
    f.db.prepare(`INSERT INTO project_io_operations(operation_id,nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,
 provider_generation,payload_digest,credential_key,original_proof,credential_end_ms,state,created_at_ms)
 VALUES('test-plan','nonce','capability',?,'platform','code.release',?,1,'provider','payload','credential','{}',0,'active',0)`).run(f.projectId, f.sourceKey);
    f.db.exec('INSERT INTO project_io_catalogues VALUES(\'test-plan\',NULL,\'{}\',0,\'pending\')');
    await expect(list()).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    f.db.exec('UPDATE project_io_catalogues SET state=\'uncertain\' WHERE operation_id=\'test-plan\'');
    await expect(list()).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    f.db.exec('UPDATE project_io_catalogues SET state=\'completed\' WHERE operation_id=\'test-plan\'');
    expect(await list()).toEqual(before);
  });

  it('serves the Workbench listing from the scoped SQL snapshot without opening draft blobs', async () => {
    const f = await fixture();
    const props = await captureResourceRead(f.runtimeConfig, f.projectId, f.program.accessToken);
    const list = (kind: 'pages' | 'prefabs') => resourceReadFetch(f.runtimeConfig, props, new Request('https://managed-store.internal/get', {
      method: 'POST',
      body: JSON.stringify({ providerKey: tileHostOf(f.grant.provider), key: `_workbench/${kind}.json`, etag: null }),
    }), f.fetchImpl);

    const pages = await list('pages');
    expect(pages.headers.get('cache-control')).toBe('private, no-store');
    expect(await pages.json()).toEqual({ pages: [{
      name: 'article',
      target: { resourceId: 'resource-😀', incarnation: 'incarnation-common', accessVersion: 1 },
      meta: expect.objectContaining({ scopeId: 'common', live: 1 }),
      drafts: [{ id: 'd-000001', seq: 1, createdAt: '', baseRev: 1, pattern: '/article' }],
      livePattern: '/article',
    }] });
    expect(await (await list('prefabs')).json()).toEqual({ pages: [{
      name: 'card',
      target: { resourceId: 'prefab-card', incarnation: 'incarnation-card', accessVersion: 1 },
      meta: expect.objectContaining({ scopeId: 'common', live: 1, type: 'unit' }),
      drafts: [],
      livePattern: null,
    }] });
    expect(f.requests).toEqual([]);
    await (await f.mutate('move')).complete();
    expect(await (await list('pages')).json()).toEqual({ pages: [] });
  });

  it('checks each scope once per list and rechecks each distinct ownership even within an allowed scope', async () => {
    const f = await fixture(1000);
    const authority = await FixedCredentialStoreReadAuthority.bind(f.projectId, f.program.accessToken,
      f.verifier, f.current, f.primary, new CurrentIdentity(f.sessions, f.sessions));
    const [article, blog] = await f.primary.list(f.projectId, 'pages');
    const [card] = await f.primary.list(f.projectId, 'prefabs');
    const stale = { ...card, accessVersion: card.accessVersion + 1 };
    const held = [article, blog, stale, { ...article, projectId: 'foreign' }, { ...blog, resourceId: 'unlisted' }];
    const can = vi.spyOn(AccessPolicy.prototype, 'can');
    const confirm = vi.spyOn(f.primary, 'confirmBatch');
    expect(await authority.confirmReadableBatch(held)).toEqual(new Set([article.resourceId]));
    expect(can.mock.calls.map(([, op, scope]) => [op, scope])).toEqual([['content.read', 'common'], ['content.read', f.blog.scope.id]]);
    expect(confirm.mock.calls[0][0]).toEqual([article, stale]);
    can.mockClear();
    await (await f.mutate('move')).complete();
    expect(await authority.confirmReadableBatch([article, card])).toEqual(new Set([card.resourceId]));
    expect(can).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[1][0]).toEqual([article, card]);
  });

  it('lists multiple resources within the unchanged original window in stable ownership order with zero R2 calls', async () => {
    const f = await fixture(1000);
    const names = Array.from({ length: 5 }, (_, index) => 'chapter' + index);
    for (const name of names) {
      f.db.prepare('INSERT INTO resource_ownership (project_id,resource_id,kind,lookup_key,incarnation,scope_id,access_version,state) VALUES (?,?,?,?,?,?,1,\'live\')')
        .run(f.projectId, 'resource-' + name, 'pages', 'pages/' + name, 'incarnation-' + name, 'common');
      f.db.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev,locked,deleted) VALUES (?,?,?,?,NULL,1,0,0)')
        .run(f.projectId, 'resource-' + name, 'pages', name);
    }
    const proof = await f.verifier.verify(f.program.accessToken);
    const original = await f.current.readForMutation(proof, f.projectId);
    const authority = await FixedCredentialStoreReadAuthority.resume(f.projectId, f.program.accessToken, f.verifier, f.current, f.primary, original, new CurrentIdentity(f.sessions, f.sessions));
    const capability = new ResourceStoreCapability(f.grant, authority, f.primary, f.fetchImpl, f.manifests);
    const listed = await capability.list('pages/');
    expect(listed.filter((e) => e.key.endsWith('/page.json')).map(entry => entry.key)).toEqual([COMMON_META, ...names.map(name => `pages/${name}/page.json`)]);
    expect(listed.filter((e) => e.key.endsWith('/page.json')).map(entry => entry.target.resourceId)).toEqual(['resource-😀', ...names.map(name => 'resource-' + name)]);
    expect(f.requests).toEqual([]);
    expect(f.sourceReads()).toBe(1);
    vi.useFakeTimers(); vi.setSystemTime(original.current.expiresAtMs + 1);
    await expect(capability.list('pages/')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
  });

  it('drains a failed parallel list batch and exposes no partial result from its successful resource reads', async () => {
    const f = await fixture();
    f.db.prepare('INSERT INTO resource_ownership (project_id,resource_id,kind,lookup_key,incarnation,scope_id,access_version,state) VALUES (?,?,?,?,?,?,1,\'live\')')
      .run(f.projectId, 'failing-resource', 'pages', 'pages/chapter', 'failing-incarnation', 'common');
    f.db.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev,locked,deleted) VALUES (?,?,?,?,NULL,1,0,0)')
      .run(f.projectId, 'failing-resource', 'pages', 'chapter');
    const failure = new Error('Primary confirmation failed');
    let active = 0; let completed = 0;
    const ports = withPrimary(f.primary, {
      confirm: async (ownership, check) => {
        active += 1;
        try {
          if (ownership.resourceId === 'failing-resource') throw failure;
          await new Promise(resolve => setTimeout(resolve, 20));
          completed += 1;
          return f.primary.confirm(ownership, check);
        } finally {
          active -= 1;
        }
      },
    });
    const authority = await FixedCredentialStoreReadAuthority.bind(f.projectId, f.program.accessToken, f.verifier, f.current, ports, new CurrentIdentity(f.sessions, f.sessions));
    const capability = new ResourceStoreCapability(f.grant, authority, ports, f.fetchImpl, f.manifests);
    await expect(capability.list('pages/')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(active).toBe(0);
    expect(completed).toBe(1);
  });

  it('blocks all personal/internal/unknown reads and raw writes even for an actual Owner session and read-write provider', async () => {
    const f = await fixture(); const cap = await f.capability(f.primary, f.session.accessToken);
    for (const key of ['conversations/u_person/index.json', 'task.json', 'onboarding.json', 'notes.json', 'resources.seed.json', 'journal.json',
      '__mosetta_mutations__/operation/plan.json', 'pages/published/%2F~article~1']) {
      expect((await cap.get(key)).status).toBe(404);
      expect(() => cap.put(key, '{}')).toThrow(CapabilityError);
      expect(() => cap.delete(key)).toThrow(CapabilityError);
    }
    expect(await (await cap.get('config.json')).json()).toEqual({ namespace: 'resource-store' });
    for (const key of [COMMON_META, COMMON_DRAFT, 'generation.json', 'icon.json', 'roots.json', 'config.json', MANIFEST_PATH]) {
      expect(() => cap.put(key, '{}')).toThrow(CapabilityError); expect(() => cap.delete(key)).toThrow(CapabilityError);
    }
    expect(await cap.list('conversations/')).toEqual([]);
    expect(await cap.list('__mosetta_mutations__/')).toEqual([]);
    expect(f.requests).toEqual([]);
  });

  it.each<{ operation: 'move' | 'delete' }>([{ operation: 'move' }, { operation: 'delete' }])('closes an old lookup lease when authoritative ownership completes a $operation after lookup', async ({ operation }) => {
    const f = await fixture(); let changed = false;
    const ports = withPrimary(f.primary, { lookup: async (project, kind, key) => {
      const found = await f.primary.lookup(project, kind, key);
      if (!changed) {
        changed = true; await (await f.mutate(operation)).complete();
      }
      return found;
    } });
    const cap = await f.capability(ports);
    expect((await cap.get(COMMON_DRAFT)).status).toBe(404);
    expect(f.requests).toEqual([]);
  });

  it('checks the SQL family fence after fresh Root current rather than trusting a cached display/profile', async () => {
    const f = await fixture(); let revoked = false;
    const ports = withPrimary(f.primary, { confirm: async (ownership, check) => {
      if (!revoked) {
        revoked = true; await f.sessions.revoke(f.program.sessionId, f.person.id, Math.floor(Date.now() / 1000));
      }
      return f.primary.confirm(ownership, check);
    } });
    const cap = await f.capability(ports);
    expect((await cap.get(COMMON_DRAFT)).status).toBe(404);
    expect(f.requests).toEqual([]);
  });

  it.each([false, true])('requires fresh family success even after SQL allowed the read (revoke=%s)', async (revoke) => {
    const f = await fixture();
    let releaseFamily!: () => void;
    const familyGate = new Promise<void>(resolve => {
      releaseFamily = resolve;
    });
    let signalSql!: () => void;
    const sqlFinished = new Promise<void>(resolve => {
      signalSql = resolve;
    });
    const actualFamily = new CurrentIdentity(f.sessions, f.sessions);
    const family: Pick<CurrentIdentity, 'read'> = { read: async (proof) => {
      await familyGate;
      return actualFamily.read(proof);
    } };
    let sqlAllowed = false;
    const primary = withPrimary(f.primary, { confirm: async (ownership, check) => {
      sqlAllowed = await f.primary.confirm(ownership, check);
      signalSql();
      return sqlAllowed;
    } });
    const authority = await FixedCredentialStoreReadAuthority.bind(f.projectId, f.program.accessToken, f.verifier, f.current, primary, family);
    const cap = new ResourceStoreCapability(f.grant, authority, primary, f.fetchImpl, f.manifests);
    const pending = cap.get(COMMON_DRAFT);
    await sqlFinished;
    expect(sqlAllowed).toBe(true);
    expect(f.requests).toEqual([]);
    if (revoke) await f.sessions.revoke(f.program.sessionId, f.person.id, Math.floor(Date.now() / 1000));
    releaseFamily();
    if (revoke) {
      await expect(pending).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
      expect(f.requests).toEqual([]);
    } else {
      expect((await pending).status).toBe(200);
      expect(f.requests).toHaveLength(1);
    }
  });

  it('rechecks after asynchronous S3 signing so revocation cannot be bypassed by a delayed signature', async () => {
    const f = await fixture(); const cap = await f.capability();
    const sign = crypto.subtle.sign.bind(crypto.subtle); let revoked = false;
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (algorithm, key, data) => {
      const signed = await sign(algorithm, key, data);
      if (!revoked) {
        revoked = true; await f.sessions.revoke(f.program.sessionId, f.person.id, Math.floor(Date.now() / 1000));
      }
      return signed;
    });
    await expect(cap.get(COMMON_DRAFT)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
    expect(f.requests).toEqual([]);
  });

  it.each(['sql-reply', 's3-signature'])('does not start protected I/O after a positive deadline expires during %s', async (delay) => {
    const f = await fixture(); let advanced = false;
    const advance = () => {
      if (!advanced) {
        advanced = true; vi.useFakeTimers(); vi.setSystemTime(Date.now() + 11_000);
      }
    };
    const ports = withPrimary(f.primary, { confirm: async (ownership, check) => {
      const allowed = await f.primary.confirm(ownership, check); if (delay === 'sql-reply') advance(); return allowed;
    } });
    const cap = await f.capability(ports);
    if (delay === 's3-signature') {
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (algorithm, key, data) => {
        const signed = await sign(algorithm, key, data); advance(); return signed;
      });
    }
    await expect(cap.get(COMMON_DRAFT)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(f.requests).toEqual([]);
  });

  it('reuses one positive catalogue decision for multiple guarded GETs without extending its original deadline', async () => {
    const f = await fixture(1000, 200);
    const snapshots = vi.spyOn(f.current, 'readForMutation');
    const cap = await f.capability();
    const original = await snapshots.mock.results[0].value as Awaited<ReturnType<CurrentProjectAccess['readForMutation']>>;
    expect((await cap.get(COMMON_META)).status).toBe(200);
    expect((await cap.get(COMMON_DRAFT)).status).toBe(200);
    expect(f.sourceReads()).toBe(1);
    expect(snapshots).toHaveBeenCalledOnce();
    expect(f.requests).toHaveLength(1);
    vi.useFakeTimers(); vi.setSystemTime(original.current.expiresAtMs + 1);
    await expect(cap.get(COMMON_DRAFT)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(f.requests).toHaveLength(1);
    expect(f.sourceReads()).toBe(1);
  });

  it('preserves the eager original positive window across later reads without extending it from fresh current', async () => {
    const f = await fixture(); const cap = await f.capability();
    expect((await cap.get(COMMON_DRAFT)).status).toBe(200);
    vi.useFakeTimers(); vi.setSystemTime(Date.now() + 11_000);
    await expect(cap.get(COMMON_DRAFT)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.requests).toHaveLength(1);
  });

  it('keeps the original source deadline for TTL0 and the original signed pass deadline after a delayed SQL success', async () => {
    const f = await fixture(0); const cap = await f.capability();
    expect((await cap.get(COMMON_DRAFT)).status).toBe(200);
    vi.useFakeTimers(); vi.setSystemTime(Date.now() + 11_000);
    await expect(cap.get(COMMON_DRAFT)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(f.requests).toHaveLength(1);
    vi.useRealTimers();
    const g = await fixture();
    const ports = withPrimary(g.primary, { confirm: async (ownership, check) => {
      const allowed = await g.primary.confirm(ownership, check);
      vi.useFakeTimers(); vi.setSystemTime(g.program.expiresAt * 1000 + 1);
      return allowed;
    } });
    const expiring = await g.capability(ports);
    await expect(expiring.get(COMMON_DRAFT)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
    expect(g.requests).toEqual([]);
  });

  it.each(['inactive-project', 'source-generation', 'role-revision'])('uses the primary %s fence after a successful fresh current read', async (change) => {
    const f = await fixture(); let changed = false;
    const ports = withPrimary(f.primary, { confirm: async (ownership, check) => {
      if (!changed) {
        changed = true;
        if (change === 'inactive-project') f.db.prepare('UPDATE projects SET status = ? WHERE id = ?').run('suspended', f.projectId);
        else if (change === 'source-generation') await f.catalogue.invalidate(f.projectId, (await f.catalogue.source(f.projectId)).sourceGeneration);
        else {
          const state = await f.registry.roleState(f.projectId);
          if (!state) throw new Error('Missing fixture role state');
          const result = await f.registry.changeRoles(f.projectId, state.revision, { userId: f.person.id }, { do: 'define', role: {
            projectId: f.projectId, id: 'extra-reader', title: 'Extra reader', includes: [], allowances: [{ permission: 'content.read', scopeId: 'common' }],
          } }, SITE_PERMISSIONS);
          if (!result.ok) throw new Error('Fixture role change failed: ' + result.code);
        }
      }
      return f.primary.confirm(ownership, check);
    } });
    const cap = await f.capability(ports);
    expect((await cap.get(COMMON_DRAFT)).status).toBe(404);
    expect(f.requests).toEqual([]);
  });

  it('supports fresh one-use TTL0 reads without inventing a positive deadline', async () => {
    const f = await fixture(0); const cap = await f.capability();
    expect((await cap.get(COMMON_DRAFT)).status).toBe(200);
    expect((await cap.get(COMMON_DRAFT)).status).toBe(200);
    expect(f.sourceReads()).toBeGreaterThanOrEqual(5);
    expect(f.requests).toHaveLength(2);
  });

  it('fails closed when the primary source configuration changes or primary verification is unavailable', async () => {
    const f = await fixture(); const cap = await f.capability();
    const generation = (await f.catalogue.source(f.projectId)).sourceGeneration;
    await f.catalogue.invalidate(f.projectId, generation);
    expect((await cap.get(COMMON_DRAFT)).status).toBe(404);
    const failing = await f.capability(withPrimary(f.primary, { confirm: () => Promise.reject(new Error('SQL unavailable')) }));
    await expect(failing.get(COMMON_DRAFT)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(f.requests).toEqual([]);
  });
});

describe('public projections and source-pinned immutable assets', () => {
  it('keeps public SSR/published prefab reuse and the exact preview projection free of identity/source I/O', async () => {
    const f = await fixture(); const before = f.sourceReads();
    const publicView = publicResourceStoreCapability(f.grant, 'public', f.fetchImpl);
    const manifest = await publicView.get(MANIFEST_PATH);
    expect(manifest.status).toBe(200);
    expect(manifest.headers.has('x-mosetta-resource-target')).toBe(false);
    expect((await publicView.get(f.prefabV1Blob.key)).status).toBe(200);
    expect((await publicView.get(f.commonDraftBlob.key)).status).toBe(404);
    expect((await publicView.get(COMMON_DRAFT)).status).toBe(404);
    const projectedMeta = await publicView.get(COMMON_META);
    expect(projectedMeta.status).toBe(200);
    expect(await projectedMeta.json()).toEqual({ live: 1, versions: { 1: 'published' } });
    const preview = publicResourceStoreCapability(f.grant, 'preview', f.fetchImpl, f.commonDraftBlob.key);
    expect((await preview.get(f.commonDraftBlob.key)).status).toBe(200);
    expect((await preview.get(f.blogDraftBlob.key)).status).toBe(404);
    expect(f.sourceReads()).toBe(before);
  });

  it('denies working/private code and all code writes; only exact provider/URL/key/SRI source leases expose declared assets', async () => {
    const bytes = 'declared immutable module asset';
    const provider: IStoreConnector = { name: 'private-code', source: 'trusted', store: 'private-code', intent: 'read-write', connector: { transport: 'web', url: 'https://trusted.test/private/' } };
    const pin = { key: 'modules/trusted/data.json', sourceUrl: 'https://trusted.test/private/modules/trusted/data.json', providerKey: 'trusted', store: 'private-code' as const, integrity: await sriOf(bytes) };
    let reads = 0; let live = true;
    const assets: ISourcePinnedStoreAssets = { entries: [pin], admit: () => Promise.resolve({ confirm: () => live ? Promise.resolve() : Promise.reject(new Error('Source revoked')), checkpoint: () => {
      if (!live) throw new Error('Source revoked');
    } }) };
    const send: typeof fetch = () => {
      reads += 1; return Promise.resolve(new Response(bytes));
    };
    const cap = new SourcePinnedStoreCapability({ provider, mode: 'read-write' }, assets, send);
    expect((await cap.get('sources/head.json')).status).toBe(404);
    expect((await cap.get('modules/other/private.json')).status).toBe(404);
    expect(await (await cap.get(pin.key)).text()).toBe(bytes);
    expect(await cap.list('')).toEqual([]);
    expect(() => cap.put(pin.key, 'changed')).toThrow(CapabilityError);
    expect(() => cap.delete(pin.key)).toThrow(CapabilityError);
    const foreign = new SourcePinnedStoreCapability({ provider: { ...provider, source: 'foreign' }, mode: 'read' }, assets, send);
    expect((await foreign.get(pin.key)).status).toBe(404);
    const wrongUrl = new SourcePinnedStoreCapability({ provider: { ...provider, connector: { transport: 'web', url: 'https://foreign.test/private/' } }, mode: 'read' }, assets, send);
    expect((await wrongUrl.get(pin.key)).status).toBe(404);
    live = false;
    await expect(cap.get(pin.key)).rejects.toThrow('Source revoked');
    expect(reads).toBe(1);
    const corrupt = new SourcePinnedStoreCapability({ provider, mode: 'read' }, { ...assets, admit: () => Promise.resolve({ confirm: () => Promise.resolve(), checkpoint: () => {} }) }, () => Promise.resolve(new Response('wrong bytes')));
    await expect(corrupt.get(pin.key)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });
});


describe('native Root resource read window restoration', () => {
  it('does not mint another positive decision window when a native invocation resumes later', async () => {
    const f = await fixture(10_000); const proof = await f.verifier.verify(f.program.accessToken);
    const original = await f.current.readForMutation(proof, f.projectId);
    vi.useFakeTimers(); vi.setSystemTime(original.current.expiresAtMs + 1);
    await expect(FixedCredentialStoreReadAuthority.resume(f.projectId, f.program.accessToken, f.verifier, f.current, f.primary, original, new CurrentIdentity(f.sessions, f.sessions))).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.requests).toEqual([]);
  });
  it('keeps TTL0 one-call semantics while rechecking a revoked family before new physical I/O', async () => {
    const f = await fixture(0); const proof = await f.verifier.verify(f.program.accessToken);
    const original = await f.current.readForMutation(proof, f.projectId); expect(original.current.cacheable).toBe(false);
    const authority = await FixedCredentialStoreReadAuthority.resume(f.projectId, f.program.accessToken, f.verifier, f.current, f.primary, original, new CurrentIdentity(f.sessions, f.sessions));
    const cap = new ResourceStoreCapability(f.grant, authority, f.primary, f.fetchImpl, f.manifests);
    expect((await cap.get(COMMON_DRAFT)).status).toBe(200);
    await f.sessions.revoke(proof.sessionId, proof.personId, Math.floor(Date.now() / 1000));
    await expect(cap.get(COMMON_DRAFT)).rejects.toMatchObject({ code: 'INVALID_PASS' }); expect(f.requests).toHaveLength(1);
  });
  it('rejects a different credential kind/person/session as a restored invocation', async () => {
    const f = await fixture(); const proof = await f.verifier.verify(f.program.accessToken);
    const original = await f.current.readForMutation(proof, f.projectId);
    await expect(FixedCredentialStoreReadAuthority.resume(f.projectId, f.session.accessToken, f.verifier, f.current, f.primary, original, new CurrentIdentity(f.sessions, f.sessions))).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });
});

describe('new native Root managed read operations', () => {
  const request = () => new Request('https://managed-store.internal/get', { method: 'POST', body: JSON.stringify({ providerKey: 'host', key: COMMON_DRAFT, etag: null }) });

  it('uses separate host connections for binding and reading and observes revocation between them', async () => {
    const f = await fixture();
    const connections: ISqlDatabase[] = [];
    const config = {
      ...f.runtimeConfig,
      database: { ...f.sql, prepare: () => {
        throw new Error('Unscoped read');
      } },
      withReadDatabase: <T>(work: (db: ISqlDatabase) => Promise<T>) => {
        const db = sqlOf(f.db);
        connections.push(db);
        return work(db);
      },
    };
    const props = await captureResourceRead(config, f.projectId, f.program.accessToken);
    const proof = await f.verifier.verify(f.program.accessToken);
    await f.sessions.revoke(proof.sessionId, proof.personId, Math.floor(Date.now() / 1000));
    await expect(resourceReadFetch(config, props, request(), f.fetchImpl)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(new Set(connections).size).toBe(2);
    expect(f.requests).toEqual([]);
  });

  it('starts a new authoritative read after an earlier operation window expired without extending an in-flight lease', async () => {
    const f = await fixture();
    const props = await captureResourceRead(f.runtimeConfig, f.projectId, f.program.accessToken);
    const past = Date.now() - 20_000;
    const expired = { ...props, original: { ...props.original, sourceExpiresAtMs: past + 10_000,
      current: { ...props.original.current, checkedAtMs: past, expiresAtMs: past + 10_000 } } };
    expect((await resourceReadFetch(f.runtimeConfig, expired, request(), f.fetchImpl)).status).toBe(200);
    expect(f.requests).toHaveLength(1); expect(f.sourceReads()).toBe(2);
    const oldProof = await f.verifier.verify(f.program.accessToken);
    expect(expired.original.current.tokenId).toBe(oldProof.tokenId);
    await expect(FixedCredentialStoreReadAuthority.resume(f.projectId, f.program.accessToken, f.verifier, f.current, f.primary,
      expired.original, new CurrentIdentity(f.sessions, f.sessions))).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.requests).toHaveLength(1);
  });

  it.each(['session', 'grant'])('refuses a later operation when its original %s was revoked', async (kind) => {
    const f = await fixture(); const props = await captureResourceRead(f.runtimeConfig, f.projectId, f.program.accessToken);
    const proof = await f.verifier.verify(f.program.accessToken);
    if (kind === 'session') await f.sessions.revoke(proof.sessionId, proof.personId, Math.floor(Date.now() / 1000));
    else await f.sessions.revokeGrant(proof.grantId!, proof.personId, Math.floor(Date.now() / 1000));
    await expect(resourceReadFetch(f.runtimeConfig, props, request(), f.fetchImpl)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(f.requests).toEqual([]);
  });

  it.each(['source', 'roles'])('never adopts a changed %s snapshot into the same invocation', async (kind) => {
    const f = await fixture(); const props = await captureResourceRead(f.runtimeConfig, f.projectId, f.program.accessToken);
    if (kind === 'source') await f.catalogue.invalidate(f.projectId, (await f.catalogue.source(f.projectId)).sourceGeneration);
    else {
      const state = await f.registry.roleState(f.projectId);
      if (!state) throw new Error('Missing fixture role state');
      const changed = await f.registry.changeRoles(f.projectId, state.revision, { userId: f.person.id }, { do: 'define', role: {
        projectId: f.projectId, id: 'new-reader', title: 'New reader', includes: [], allowances: [{ permission: 'content.read', scopeId: 'common' }],
      } }, SITE_PERMISSIONS);
      expect(changed.ok).toBe(true);
    }
    await expect(resourceReadFetch(f.runtimeConfig, props, request(), f.fetchImpl)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.requests).toEqual([]);
  });

  it('does not fall back to its original permission snapshot when fresh authority is unavailable', async () => {
    const f = await fixture(); const props = await captureResourceRead(f.runtimeConfig, f.projectId, f.program.accessToken);
    f.outage();
    await expect(resourceReadFetch(f.runtimeConfig, props, request(), f.fetchImpl)).rejects.toThrow();
    expect(f.requests).toEqual([]);
  });
});


describe('managed listing and response incarnation fence', () => {
  it('rechecks the same Root credential on list and stops after revocation', async () => {
    const f = await fixture(0); const proof = await f.verifier.verify(f.program.accessToken);
    const authority = await FixedCredentialStoreReadAuthority.bind(f.projectId, f.program.accessToken, f.verifier, f.current, f.primary, new CurrentIdentity(f.sessions, f.sessions));
    const cap = new ResourceStoreCapability(f.grant, authority, f.primary, f.fetchImpl, f.manifests);
    await f.sessions.revoke(proof.sessionId, proof.personId, Math.floor(Date.now() / 1000));
    await expect(cap.list('pages/article/')).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });

  it.each(['move', 'delete'] as const)('does not expose delayed R2 body bytes after a completed %s changed ownership', async (operation) => {
    const f = await fixture(0);
    const authority = await FixedCredentialStoreReadAuthority.bind(f.projectId, f.program.accessToken, f.verifier, f.current, f.primary, new CurrentIdentity(f.sessions, f.sessions));
    const cap = new ResourceStoreCapability(f.grant, authority, f.primary, async () => {
      const change = await f.mutate(operation); await change.complete(); return new Response('foreign incarnation bytes');
    }, f.manifests);
    const response = await cap.get(COMMON_DRAFT); expect(response.status).toBe(404); expect(await response.text()).toBe('');
  });

  it('does not expose names on list after ownership moved', async () => {
    const f = await fixture(0);
    const ports = withPrimary(f.primary, {
      confirm: async (ownership, check) => {
        const change = await f.mutate('move'); await change.complete();
        return f.primary.confirm(ownership, check);
      },
    });
    const authority = await FixedCredentialStoreReadAuthority.bind(f.projectId, f.program.accessToken, f.verifier, f.current, ports, new CurrentIdentity(f.sessions, f.sessions));
    const cap = new ResourceStoreCapability(f.grant, authority, ports, f.fetchImpl, f.manifests);
    expect(await cap.list('pages/article/')).toEqual([]);
  });
});


const previewKey = 'synthetic Root technical preview key';
async function previewFixture(ttlMs = 0) {
  const f = await fixture(ttlMs);
  const config = { database: f.sql, ttlMs, verifier: f.verifier, ticketKey: previewKey,
    providers: () => [f.grant.provider, { name: 'code', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://code.test/' } }],
    permissions: new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} }))) };
  const grant = await issuePreview(config, f.projectId, f.program.accessToken, 'article.d-000001', Date.now() + 3600_000);
  const opened = await openPreview(config, f.projectId, 'article.d-000001', grant);
  const request = () => new Request('https://preview.internal/get', { method: 'POST', body: JSON.stringify({ providerKey: 'host', key: COMMON_DRAFT, etag: null }) });
  return { ...f, config, grant, opened, request };
}
describe('primary-bound technical preview', () => {
  it('uses saved primary scope instead of poisoned R2 scope and keeps a programme Owner within its floor', async () => {
    const f = await previewFixture(); expect(f.grant.target).toEqual({ resourceId: 'resource-😀', incarnation: 'incarnation-common', accessVersion: 1 });
    await expect(issuePreview(f.config, f.projectId, f.program.accessToken, 'hidden.d-000001', Date.now() + 60_000)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const response = await previewFetch(f.config, f.opened.props, f.request(), f.fetchImpl); expect((await response.json()).content).toBe('Common private');
    expect(JSON.parse(response.headers.get('x-mosetta-resource-target')!)).toEqual(f.grant.target);
  });
  it('rejects malformed, tampered, different-project and different-selector grants before physical I/O', async () => {
    const f = await previewFixture();
    for (const grant of [{ target: f.grant.target, proof: 'fake' }, { ...f.grant, target: { ...f.grant.target, accessVersion: 2 } }])
      await expect(openPreview(f.config, f.projectId, 'article.d-000001', grant)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(openPreview(f.config, 'foreign-project', 'article.d-000001', f.grant)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(openPreview(f.config, f.projectId, 'article.d-000002', f.grant)).rejects.toMatchObject({ code: 'FORBIDDEN' }); expect(f.requests).toEqual([]);
  });
  it.each(['move', 'delete'] as const)('closes old viewed targets when %s completes', async (operation) => {
    const f = await previewFixture(); const change = await f.mutate(operation);
    await change.complete(); await expect(openPreview(f.config, f.projectId, 'article.d-000001', f.grant)).rejects.toMatchObject({ code: 'FORBIDDEN' }); expect(f.requests).toEqual([]);
  });
  it('does not redirect a deleted resource grant to a new incarnation under the same lookup', async () => {
    const f = await previewFixture(); await (await f.mutate('delete')).complete();
    await f.ownership.seed([{ projectId: f.projectId, resourceId: 'replacement-resource', incarnation: 'replacement-incarnation', kind: 'pages', lookupKey: 'pages/article', scopeId: f.blog.scope.id, accessVersion: 1 }]);
    await expect(openPreview(f.config, f.projectId, 'article.d-000001', f.grant)).rejects.toMatchObject({ code: 'FORBIDDEN' }); expect(f.requests).toEqual([]);
  });
  it('buffers a delayed R2 body until the same target and active state are confirmed again', async () => {
    const f = await previewFixture();
    await expect(previewFetch(f.config, f.opened.props, f.request(), async () => {
      await (await f.mutate('move')).complete(); return new Response('foreign bytes');
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('uses the original ticket deadline on a later I/O phase', async () => {
    const f = await previewFixture(); vi.useFakeTimers(); vi.setSystemTime(Date.now() + 3600_001);
    await expect(previewFetch(f.config, f.opened.props, f.request(), f.fetchImpl)).rejects.toMatchObject({ code: 'FORBIDDEN' }); expect(f.requests).toEqual([]);
  });
  it('keeps explicit technical reads independent of a human profile service after checked issuance', async () => {
    const f = await previewFixture();
    const readonly = { database: f.config.database, providers: f.config.providers, ticketKey: previewKey };
    const opened = await openPreview(readonly, f.projectId, 'article.d-000001', f.grant);
    expect((await previewFetch(readonly, opened.props, f.request(), f.fetchImpl)).status).toBe(200);
  });
  it('rejects a source generation change before returning any technical bytes', async () => {
    const f = await previewFixture(); const source = await f.catalogue.source(f.projectId);
    await f.catalogue.invalidate(f.projectId, source.sourceGeneration);
    await expect(openPreview(f.config, f.projectId, 'article.d-000001', f.grant)).rejects.toMatchObject({ code: 'FORBIDDEN' }); expect(f.requests).toEqual([]);
  });
  it('does not issue a Root transfer after async signing exhausts its original positive window', async () => {
    const f = await fixture(10_000); const now = Date.now(); const originalSign = crypto.subtle.sign.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (algorithm, key, data) => {
      const signed = await originalSign(algorithm, key, data);
      if ((typeof algorithm === 'string' ? algorithm : algorithm.name) === 'HMAC') {
        vi.useFakeTimers(); vi.setSystemTime(now + 20_000);
      }
      return signed;
    });
    const config = { database: f.sql, ttlMs: 10_000, verifier: f.verifier, ticketKey: previewKey,
      providers: () => [f.grant.provider, { name: 'code', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://code.test/' } }],
      permissions: new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} }))) };
    await expect(issuePreview(config, f.projectId, f.program.accessToken, 'article.d-000001', now + 3600_000)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });
  it('requires viewed v2 saved targets and retains the existing any-look-only policy', async () => {
    const f = await previewFixture(); const now = new Date(); const by = { sub: 'fixture-person', via: 'fixture', login: 'Fixture' };
    const old = await signSession({ ...by, aud: 'view:site.test:article.d-000001:' }, 'host-key', now, 60);
    expect(await verifyViewGrant(old, 'site.test', 'host-key', now)).toBeNull();
    const signed = await signViewGrant(by, 'site.test', { previewToken: 'article.d-000001', override: null, resource: f.grant }, 'host-key', now, 60);
    expect((await verifyViewGrant(signed, 'site.test', 'host-key', now))?.viewed.resource).toEqual(f.grant);
    const looked = await signViewGrant(by, 'site.test', { previewToken: null, override: '*', resource: null }, 'host-key', now, 60);
    expect((await verifyViewGrant(looked, 'site.test', 'host-key', now))?.viewed.override).toBe('*');
  });
});
