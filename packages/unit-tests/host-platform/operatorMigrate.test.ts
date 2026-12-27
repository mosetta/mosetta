import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { SITE_PERMISSIONS } from '../../content/src/access';
import { createContentSchemas } from '../../content/src/content';
import { contentBlobOf } from '../../content/src/manifest';
import {
  apiCodeIoPort,
  apiEnsurePalette,
} from '../../host-platform/src/authorities';
import {
  createApiHost,
  handleApiOperatorRoute,
  handlePlatformInternalRoutes,
  portablePlatformPreviewReadConfigOf,
} from '../../host-platform/src/wiring';
import type { IPortableApiReady } from '../../host-platform/src/wiring/apiWiringReach';
import { serveApi } from '../../host-platform/src/platform/apiHost';
import { applyRegistrySchema } from '../../host-platform/src/platform/registryDatabase';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import { rootContentController } from '../../host-platform/src/authorities/content/contentRuntime';
import type { IApiCodeIoConfig } from '../../host-platform/src/authorities/apiCodeIo';
import type { IProjectAuthorizationBinding } from '../../host-platform/src/authorization/projectAuthorization';
import type { IRootPreviewReadConfig } from '../../host-platform/src/authorities/previewAuthority';
import type { PlatformInternalHttp } from '../../host-platform/src/authorities/platformInternalHttp';
import {
  inspectManagedPalettePages,
  installManagedPalettePages,
  parseManagedPageSelection,
  upgradeManagedPalettePages,
} from '../../host-platform/src/authorities/content/managedPalettePages';
import { externalReadStore, putExternalFile } from '../../host-platform/src/palettes/externalCodeStore';
import { providersFor } from '../../host-platform/src/platform/provisioning';
import { IdentityApiAccess, IdentityReplies } from '../../auth-service/src/consumerEntry';
import type { IIdentityServiceBinding } from '../../auth-service/src/consumerEntry';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  AccessPassVerifier,
  CurrentIdentity,
  CurrentProjectAccess,
  GrantCeilings,
  IdentityError,
  IdentityService,
  IdentitySessionManager,
} from '../../identity/src/identity';
import { AccessPolicy, RolePolicy } from '../../server-action/src/access/access';
import { serverSchemaBuilder } from '../../server-action/src/server/server';
import type { IDatabaseRpc } from '../../server-action/src/server/server';
import { aesGcmSealer, HOST_HELD_SCOPE, ProjectSecrets, SqlSecrets } from '../../server/src/secrets';
import { PALETTE_ID_RE, REGISTRY_MIGRATIONS, SqlContentManifest, SqlIdentitySessions, SqlPaletteCapabilityStore, SqlProjectResourceCatalogues, SqlRegistry } from '../../tenancy/src/tenancy';
import { d1Like, migrated } from '../tenancy/sqlite';
import { EMPTY_STORE_INDEX, threeTierResponseFor, threeTierStoreFiles } from '../catalogFixture';

const LEGACY_NS = ['', 'ns', ''].join('_');
const SEAL_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => (i * 13 + 5) % 256)));
const INTERNAL_SECRET = 'operator-migration-test-secret';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function rpcOf(db: DatabaseSync): IDatabaseRpc {
  return {
    query: (sql, params = []) => {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql)) {
        const rows = stmt.all(...params as never[]) as Record<string, unknown>[];
        const columns = rows.length ? Object.keys(rows[0]) : [];
        return Promise.resolve({
          columns,
          rows: rows.map((r) => columns.map((c) => r[c])),
          changes: 0,
          lastRowId: 0,
          rowsRead: rows.length,
          rowsWritten: 0,
        });
      }
      const res = stmt.run(...params as never[]);
      return Promise.resolve({
        columns: [],
        rows: [],
        changes: Number(res.changes),
        lastRowId: Number(res.lastInsertRowid ?? 0),
        rowsRead: 0,
        rowsWritten: Number(res.changes),
      });
    },
    batch: (items) => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const item of items) {
          const res = db.prepare(item.sql).run(...(item.params ?? []) as never[]);
          out.push({ columns: [], rows: [], changes: Number(res.changes), lastRowId: Number(res.lastInsertRowid ?? 0), rowsRead: 0, rowsWritten: Number(res.changes) });
        }
        db.exec('COMMIT');
        return Promise.resolve(out);
      } catch (err) {
        db.exec('ROLLBACK');
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
    migrate: () => Promise.resolve([]),
  };
}

function insertSystemProject(
  db: DatabaseSync,
  options: { readonly id: string; readonly subdomain: string; readonly namespace?: string; readonly ownerId: string },
): void {
  const ns = options.namespace ?? options.subdomain;
  db.prepare(
    'INSERT INTO projects (id, subdomain, namespace, status, ready, mode, storage_bucket, storage_prefix, created_at) '
    + 'VALUES (?, ?, ?, \'active\', 1, \'shared\', NULL, ?, \'2026-12-01T00:00:00Z\')',
  ).run(options.id, options.subdomain, ns, `projects/${options.id}/`);
  db.prepare('INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) VALUES (?, \'common\', \'Common\', \'common\', \'\', 1, \'2026-12-01T00:00:00Z\')')
    .run(options.id);
  db.prepare('INSERT INTO project_access_versions (project_id, revision) VALUES (?, 1)').run(options.id);
  db.prepare('INSERT INTO project_roles (project_id, id, title, allowances, includes) VALUES (?, ?, ?, ?, ?)')
    .run(options.id, 'owner', 'Owner', JSON.stringify([{ permission: '*', scopeId: '*' }]), '[]');
  db.prepare('INSERT INTO grants (project_id, user_id, role_id) VALUES (?, ?, \'owner\')')
    .run(options.id, options.ownerId);
}

async function setupMigrationHarness(legacy = false) {
  const raw = migrated();
  databases.push(raw);
  const sql = d1Like(raw);
  const registry = new SqlRegistry(sql);
  const operator = await registry.signIn({ issuer: 'https://auth.test', subject: 'op', login: 'operator' });
  const tenant = await registry.signIn({ issuer: 'https://auth.test', subject: 'ten', login: 'tenant' });
  const cabinetId = 'proj_cabinet';
  const assistantId = 'proj_assistant';
  const templateId = 'proj_template';
  const docsId = 'proj_docs';
  const system = legacy ? 'cabinet' : 'platform';
  insertSystemProject(raw, { id: cabinetId, subdomain: system, namespace: system, ownerId: operator.id });
  insertSystemProject(raw, { id: assistantId, subdomain: 'assistant', namespace: 'assistant', ownerId: operator.id });
  insertSystemProject(raw, { id: templateId, subdomain: 'template', namespace: 'template', ownerId: operator.id });
  insertSystemProject(raw, { id: docsId, subdomain: 'docs', namespace: 'docs', ownerId: operator.id });

  const policy = new AccessPassPolicy({ issuer: 'https://auth.test', audience: 'mosetta:test' });
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'op-test' }] }, 'op-test');
  const sessions = new SqlIdentitySessions(sql);
  const manager = new IdentitySessionManager(policy, keys, sessions);
  const verifier = new AccessPassVerifier(policy, keys);
  const opSession = await manager.open({ personId: operator.id, kind: 'session', label: 'Operator' });
  const tenSession = await manager.open({ personId: tenant.id, kind: 'session', label: 'Tenant' });

  const operations = [
    ...SITE_PERMISSIONS,
    { name: legacy ? '@mosetta/cabinet.operate' : '@mosetta/platform.operate', target: 'project' as const, title: 'Operate', about: 'Operate' },
    { name: '@mosetta/assistant.use', target: 'project' as const, title: 'Use assistant', about: 'Use assistant' },
  ];
  const capabilities = new CurrentProjectAccess(sessions, sessions, {
    read: async (personId, projectId) => {
      const state = await registry.roleState(projectId, [personId]);
      if (!state) throw new IdentityError('FORBIDDEN');
      const may = new RolePolicy(projectId, state.roles, state.scopeIds, operations)
        .expand(state.members.filter((m) => m.userId === personId).map(({ roleId }) => ({ roleId })));
      return { projectId, accessRevision: state.revision, scopeIds: state.scopeIds, may, operations, checkedAtMs: Date.now(), expiresAtMs: Date.now() + 10_000 };
    },
  });
  const service = new IdentityService(keys, verifier, new CurrentIdentity(sessions, sessions), capabilities, manager, {
    person: (id) => registry.user({ id }),
  });
  const unavailable = () => Promise.reject(new Error('unused'));
  const binding: IIdentityServiceBinding = {
    publicKeys: () => Promise.resolve({ ok: true, value: service.jwks() }),
    current: (token, target, fresh) => IdentityReplies.capture(() => service.current(token, target, { fresh })),
    profile: (token) => IdentityReplies.capture(() => service.profile(token)),
    browserAccess: unavailable,
    refresh: unavailable,
    redeemBrowser: unavailable,
    prepareBrowser: unavailable,
    completeBrowser: unavailable,
    revokeBrowser: unavailable,
    delegate: unavailable,
  };

  const storeTemplate = [
    {
      name: 'project-content',
      store: 'content',
      intent: 'read-write',
      connector: { transport: 's3', endpoint: 'https://s3.test/', bucket: 'content', prefix: '{contentPrefix}', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } },
    },
    { name: 'platform-cdn', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/projects/platform/' } },
    { name: 'palette-cdn', store: 'public-code', intent: 'read', source: 'palette', connector: { transport: 'web', url: 'https://code.test/projects/{subdomain}/' } },
    { name: 'platform-server', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://server-code.test/projects/platform/' } },
  ];
  const objectStore = new Map<string, { body: string; etag: string }>();
  const codeStore = new Map<string, string>();
  let etagSeq = 0;

  const platformCatalog = [
    { id: '@mosetta/editor@0.0.96/page/component' },
    { id: '@mosetta/editor@0.0.96/hostFallback/component' },
    { id: '@mosetta/editor@0.0.96/workbenchHome/component' },
    { id: '@mosetta/ui-kit-react@0.0.9/heading/component' },

    { id: '@mosetta/platform@0.0.46/main/component' },
    { id: '@mosetta/platform@0.0.46/projects/component' },
  ];

  const contentFetch: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const code = codeStore.get(url);
    if (method === 'GET' && code !== undefined) return new Response(code, { headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://code.test/projects/platform/') && method === 'GET') {
      return threeTierResponseFor(url.slice('https://code.test/projects/platform/'.length), platformCatalog);
    }
    const parsedUrl = new URL(url);
    if (parsedUrl.origin !== 'https://s3.test' || !parsedUrl.pathname.startsWith('/content/')) return new Response(null, { status: 404 });
    const key = decodeURIComponent(parsedUrl.pathname.slice('/content/'.length));
    if (method === 'GET') {
      const hit = objectStore.get(key);
      return hit ? new Response(hit.body, { status: 200, headers: { etag: hit.etag, 'content-type': 'application/json' } }) : new Response(null, { status: 404 });
    }
    if (method === 'PUT') {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const existing = objectStore.get(key);
      if (headers.get('if-none-match') === '*' && existing) return new Response(null, { status: 412 });
      const ifMatch = headers.get('if-match');
      if (ifMatch && (!existing || existing.etag !== ifMatch)) return new Response(null, { status: 412 });
      const bodyText = input instanceof Request ? await input.text() : typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array);
      const etag = `"etag-${++etagSeq}"`;
      objectStore.set(key, { body: bodyText, etag });
      return new Response(null, { status: 200, headers: { etag } });
    }
    return new Response(null, { status: 405 });
  };

  const secrets = new ProjectSecrets(new SqlSecrets(sql), aesGcmSealer(() => Promise.resolve(SEAL_KEY)));
  const previewReadConfig = (): IRootPreviewReadConfig => portablePlatformPreviewReadConfigOf(sql, { storeTemplate, secrets }, 'ticket-key');
  const unusedBinding = {} as IProjectAuthorizationBinding;
  const unusedInternalHttp = { handle: () => Promise.resolve(null) } as unknown as PlatformInternalHttp;

  const platformFetch = async (req: Request) => {
    const res = await handlePlatformInternalRoutes(req, {
      internalSecret: INTERNAL_SECRET,
      projectAuthorizationSource: () => unusedBinding,
      previewReadConfig,
      contentFetch: () => contentFetch,
      internalHttp: () => unusedInternalHttp,
    });
    return res ?? new Response(null, { status: 404 });
  };

  const callOperator = (path: string, token = opSession.accessToken, body?: unknown) => handleApiOperatorRoute(
    new Request(`https://api.test/v1/operator/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    }),
    {
      target: () => ({ cabinetProjectId: cabinetId, operatorPermission: '@mosetta/platform.operate', open: () => rpcOf(raw) }),
      createIdentity: (req) => new IdentityApiAccess(req, { IDENTITY_ISSUER: policy.issuer, IDENTITY_AUDIENCE: policy.audience, IDENTITY_AUTHORITY: binding }),
      internalSecret: INTERNAL_SECRET,
      platformBinding: () => ({ fetch: platformFetch }),
    },
  );

  return {
    raw,
    sql,
    registry,
    operator,
    tenant,
    cabinetId,
    assistantId,
    templateId,
    docsId,
    opSession,
    tenSession,
    secrets,
    objectStore,
    codeStore,
    contentFetch,
    storeTemplate,
    verifier,
    sessions,
    manager,
    binding,
    policy,
    callOperator,
    callOperatorMigrate: (query: string, token?: string, body?: unknown) => callOperator(`migrate${query}`, token, body),
  };
}

describe('POST /v1/operator/system-pages', () => {
  it('refreshes only the original locked editor routes, checks the release digest and resumes by cursor', async () => {
    const f = await setupMigrationHarness();
    const app = 'https://code.test/projects/platform/';
    const palette = '@mosetta/editor';
    const version = '0.0.97';
    const entries = [
      ['workbench', '/workbench/{...rest}'], ['workbenchEditor', '/workbench/{kind}/{name}'], ['workbenchList', '/workbench/{kind}'],
      ['workbenchPalettes', '/workbench/palettes/{...name}'],
      ['workbenchApi', '/workbench/api/{...rest}'], ['workbenchActions', '/workbench/actions'], ['workbenchDatabase', '/workbench/database'], ['workbenchMcp', '/workbench/mcp'], ['workbenchDomains', '/workbench/domains'],
      ['workbenchSecrets', '/workbench/secrets'], ['workbenchScopes', '/workbench/scopes/{...rest}'],
      ['workbenchPeople', '/workbench/people/{...rest}'], ['workbenchRoles', '/workbench/roles/{...rest}'],
      ['workbenchMemory', '/workbench/memory'], ['workbenchAssistant', '/workbench/assistant'],
    ].map(([name, pattern]) => ({ name, kind: 'pages', document: { id: name, pattern, reference: palette + '@' + version + '/page',
      children: [{ id: 'shell', reference: '@mosetta/editor@live/workbench/prefab', children: [] }] } }));
    const bytes = JSON.stringify({ format: 1, palette, version, entries });
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bytes))).toString('hex');
    for (const [key, body] of threeTierStoreFiles([{ id: `${palette}@${version}/page/component`, integrity: 'sha256-fixture' }])) {
      f.codeStore.set(app + key, JSON.stringify(body));
    }
    f.codeStore.set(app + `${palette}@${version}/page/page.component.js`, 'export default {}');
    f.codeStore.set(app + `${palette}@${version}/site-pages.json`, bytes);
    f.codeStore.set(app + 'prefabs/@mosetta/editor/workbench.json', JSON.stringify({
      root: { id: 'workbench', reference: palette + '@' + version + '/page', children: [] },
    }));
    const id = f.templateId;
    f.raw.prepare('INSERT INTO project_content_heads(project_id,revision,generation,config_json,synced_revision,updated_at_ms) VALUES (?,1,\'g\',\'{}\',1,1)').run(id);
    for (const { name, document } of entries.slice(0, 3)) {
      f.raw.prepare('INSERT INTO resource_ownership VALUES(?,?,\'pages\',?,?,\'common\',1,\'live\')').run(id, name, 'pages/' + name, name);
      f.raw.prepare(`INSERT INTO project_content_entities(project_id,resource_id,kind,name,live_rev,next_rev,locked,palette_origin_json)
        VALUES(?,?,'pages',?,1,2,?,?)`).run(id, name, name, Number(name !== 'workbenchList'),
        name === 'workbenchList' ? null : JSON.stringify({ palette, version: '0.0.96', entry: name }));
      f.raw.prepare('INSERT INTO project_content_versions VALUES(?,?,1,\'published\',\'blob\',\'sha\',?,NULL,1)')
        .run(id, name, name === 'workbenchEditor' ? '/custom' : document.pattern);
    }
    const apply = (cursor: string, hash = digest) => f.callOperator('system-pages', undefined,
      { action: 'apply', site: 'editor', version, cursor, digest: hash });
    expect((await apply('', '0'.repeat(64)))?.status).toBe(409);
    expect(await (await apply(''))?.json()).toEqual({ ok: true, updated: 13, next: id });
    expect(await (await apply(id))?.json()).toEqual({ ok: true, updated: 0, next: null });
    expect(f.raw.prepare('SELECT name,live_rev FROM project_content_entities ORDER BY name').all()).toEqual([
      { name: 'workbench', live_rev: 2 }, { name: 'workbenchActions', live_rev: 1 }, { name: 'workbenchApi', live_rev: 1 }, { name: 'workbenchAssistant', live_rev: 1 },
      { name: 'workbenchDatabase', live_rev: 1 }, { name: 'workbenchDomains', live_rev: 1 }, { name: 'workbenchEditor', live_rev: 1 }, { name: 'workbenchList', live_rev: 1 },
      { name: 'workbenchMcp', live_rev: 1 }, { name: 'workbenchMemory', live_rev: 1 }, { name: 'workbenchPalettes', live_rev: 1 },
      { name: 'workbenchPeople', live_rev: 1 }, { name: 'workbenchRoles', live_rev: 1 }, { name: 'workbenchScopes', live_rev: 1 },
      { name: 'workbenchSecrets', live_rev: 1 },
    ]);
  });

  it('validates the live palette before atomically refreshing system pages and preserving drafts', async () => {
    const f = await setupMigrationHarness();
    const palette = '@mosetta/platform';
    const version = '0.0.47';
    expect(await f.registry.ensurePalette(f.cabinetId, palette, undefined, { allowPlatformReserved: true })).toMatchObject({ ok: true });

    const app = 'https://code.test/projects/platform/';
    const platform = 'https://server-code.test/projects/platform/';
    const module = '@mosetta/editor@0.0.96/mcp/mcp.server.mjs';
    const entries = [
      { kind: 'pages', name: 'home', document: { id: 'home', reference: `${palette}@${version}/main/component`, pattern: '/', children: [] } },
      { kind: 'pages', name: 'workbench', locked: true, document: { id: 'workbench', reference: '@mosetta/editor@0.0.96/page/component', pattern: '/workbench', children: [] } },
      { kind: 'pages', name: 'mcp', locked: true, document: {
        id: 'mcp', reference: '@mosetta/editor@0.0.96/mcp/server', pattern: '/mcp',
        endpoint: { kind: 'handler', handler: 'mcp' }, children: [],
      } },
    ];
    const seedRelease = (release: string, documents: readonly unknown[]) => {
      for (const [key, body] of threeTierStoreFiles([{ id: `${palette}@${release}/main/component`, integrity: 'sha256-fixture' }, { id: '@mosetta/editor@0.0.96/page/component', integrity: 'sha256-fixture' }])) {
        f.codeStore.set(app + key, JSON.stringify(body));
      }
      f.codeStore.set(app + `${palette}@${release}/main/main.component.js`, 'export default {}');
      f.codeStore.set(app + `${palette}@${release}/site-pages.json`, JSON.stringify({ format: 1, palette, version: release, entries: documents }));
    };
    const plan = (release = version) => f.callOperator('system-pages', undefined, { action: 'plan', site: 'platform', version: release });
    const apply = (digest: string, release = version) => f.callOperator('system-pages', undefined, { action: 'apply', site: 'platform', version: release, digest });
    const entities = () => f.raw.prepare('SELECT name, live_rev, locked, endpoint FROM project_content_entities WHERE project_id = ? ORDER BY name').all(f.cabinetId);
    seedRelease(version, entries);
    f.codeStore.set('https://code.test/projects/platform/@mosetta/editor@0.0.96/page/page.component.js', 'export default {}');
    for (const [key, body] of threeTierStoreFiles([{ id: '@mosetta/editor@0.0.96/mcp/server', offers: { handlers: [{ name: 'mcp' }] } }])) {
      f.codeStore.set(platform + key, JSON.stringify(body));
    }

    await expect(f.callOperator('system-pages', f.tenSession.accessToken, { action: 'plan', site: 'platform', version })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const missing = await plan();
    expect(missing?.status).toBe(409);
    expect(await missing?.json()).toMatchObject({ error: { code: 'MISSING_REFERENCE', message: expect.stringContaining('server artifact') } });
    expect(f.objectStore.size).toBe(0);
    expect(entities()).toEqual([]);

    f.codeStore.set(platform + module, 'export default {}');
    const preview = await plan();
    expect(preview?.status, await preview?.clone().text()).toBe(200);
    const first = await preview?.json() as { readonly digest: string };
    expect((await apply('0'.repeat(64)))?.status).toBe(409);
    expect(entities()).toEqual([]);
    expect((await apply(first.digest))?.status).toBe(200);
    expect(entities()).toEqual([
      { name: 'home', live_rev: 1, locked: 0, endpoint: null },
      { name: 'mcp', live_rev: 1, locked: 1, endpoint: 'handler' },
      { name: 'workbench', live_rev: 1, locked: 1, endpoint: null },
    ]);

    const home = f.raw.prepare('SELECT resource_id FROM project_content_entities WHERE project_id = ? AND name = ?').get(f.cabinetId, 'home') as { resource_id: string };
    const blob = contentBlobOf(entries[0].document);
    f.raw.prepare('INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, updated_at_ms) VALUES (?, ?, ?, 1, 1, ?, ?, 0)')
      .run(f.cabinetId, home.resource_id, 'draft-home', blob.key, blob.sha256);
    const newer = '0.0.48';
    seedRelease(newer, [{ ...entries[0], document: { ...entries[0].document, reference: `${palette}@${newer}/main/component` } }, ...entries.slice(1)]);
    expect((await plan())?.status).toBe(409);
    const next = await (await plan(newer))?.json() as { readonly digest: string };
    const contender = await Promise.all([apply(next.digest, newer), apply(next.digest, newer)]);
    expect(contender.map((response) => response?.status).sort()).toEqual([200, 409]);
    expect(await contender.find((response) => response?.status === 409)?.json()).toMatchObject({ error: { code: 'PROJECT_CHANGED' } });
    const again = await apply(next.digest, newer);
    expect(again?.status).toBe(200);
    expect(await again?.json()).toMatchObject({ changes: expect.arrayContaining([expect.objectContaining({ name: 'home', operation: 'unchanged', revision: 2 })]) });
    const history = f.raw.prepare('SELECT rev, status FROM project_content_versions WHERE project_id = ? AND resource_id = ? ORDER BY rev')
      .all(f.cabinetId, home.resource_id);
    expect(history).toEqual([{ rev: 1, status: 'archived' }, { rev: 2, status: 'published' }]);
    const draft = f.raw.prepare('SELECT base_rev, blob_sha256 FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
      .get(f.cabinetId, home.resource_id, 'draft-home');
    expect(draft).toEqual({ base_rev: 1, blob_sha256: blob.sha256 });
    const projected = f.objectStore.get(`projects/${f.cabinetId}/manifest.json`);
    expect(projected?.body).toContain('/workbench');
    expect(projected?.body).toContain('/mcp');
  });
});

describe('POST /v1/operator/migrate (?migrateScopes=1 & ?migrateContent=1) and SQLite reserved palette claim', () => {
  it('accepts the old operator only for the initial registry migration on the old project', async () => {
    const f = await setupMigrationHarness(true);
    const token = (await f.manager.open({
      personId: f.operator.id, kind: 'program', label: 'stage bootstrap',
      grant: { id: 'legacy', ceiling: [{ projectId: f.cabinetId, permission: '@mosetta/cabinet.operate', scopeId: '*' }] },
    })).accessToken;
    await expect(f.callOperatorMigrate('?migrateScopes=1', token)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.callOperatorMigrate('', f.tenSession.accessToken)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await f.callOperatorMigrate('', token))?.status).toBe(200);
    f.raw.exec(REGISTRY_MIGRATIONS.find((step) => step.name === '0017_platform_project')!.sql);
    const stale = await f.manager.open({
      personId: f.operator.id, kind: 'program', label: 'stale',
      grant: { id: 'legacy2', ceiling: [{ projectId: f.cabinetId, permission: '@mosetta/cabinet.operate', scopeId: '*' }] },
    });
    await expect(f.callOperatorMigrate('', stale.accessToken)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await f.sessions.grant('legacy'))?.ceiling).toEqual([
      { projectId: f.cabinetId, permission: '@mosetta/platform.operate', scopeId: '*' },
    ]);
  });

  it('confirms the primary migration journal when every requested step was already applied', async () => {
    const f = await setupMigrationHarness();
    const response = await f.callOperatorMigrate('');
    expect(await response?.json()).toEqual({ ok: true, applied: [], recordedMigrations: REGISTRY_MIGRATIONS.map((step) => step.name) });
  });

  it('uses the operator pass ceiling before modifying the registry', async () => {
    const f = await setupMigrationHarness();
    const program = await f.manager.open({ personId: f.operator.id, kind: 'program', label: 'Read only', grant: {
      id: 'readonly-program', ceiling: [{ projectId: f.cabinetId, permission: 'content.read', scopeId: 'common' }],
    } });
    await expect(f.callOperatorMigrate('', program.accessToken)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await f.callOperatorMigrate(''))?.status).toBe(200);
  });
  it('re-seals legacy /<ns> and /<ns>/<tile> secrets under /@mosetta/... via AES-GCM without leaking values and is idempotent', async () => {
    const f = await setupMigrationHarness();
    await f.secrets.set(f.assistantId, { scope: '/assistant', name: 'OPENAI_API_KEY', value: 'sk-live-secret-123', secret: true }, 'github:op');
    await f.secrets.set(f.assistantId, { scope: '/assistant/chat', name: 'CHAT_KEY', value: 'chat-secret-456', secret: true }, 'github:op');
    await f.secrets.set(f.assistantId, { scope: '/assistant', name: 'ONBOARDING_MODEL', value: 'gpt-4.1-mini', secret: false }, 'github:op');
    await f.secrets.set(f.assistantId, { scope: '/@mosetta/assistant', name: 'EXISTING_KEY', value: 'keep-existing', secret: true }, 'github:op');
    await f.secrets.set(f.assistantId, { scope: '/', name: 'ROOT_KEY', value: 'root-val', secret: true }, 'github:op');
    await f.secrets.hold(f.assistantId, 'HOST_ONLY', 'host-secret', 'github:op');
    await f.secrets.set(f.cabinetId, { scope: '/cabinet', name: 'PLATFORM_PROVIDERS', value: '[{"store":"content"}]', secret: true }, 'github:op');

    // Non-operator is rejected
    await expect(f.callOperatorMigrate('?migrateScopes=1', f.tenSession.accessToken)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const res = await f.callOperatorMigrate('?migrateScopes=1');
    expect(res?.status).toBe(200);
    const jsonText = await res!.text();
    expect(jsonText).not.toContain('sk-live-secret-123');
    expect(jsonText).not.toContain('chat-secret-456');
    expect(jsonText).not.toContain('keep-existing');
    expect(jsonText).not.toContain('host-secret');

    const body = JSON.parse(jsonText) as { ok: boolean; migrated: { subdomain: string; fromScope: string; toScope: string; name: string }[] };
    expect(body.ok).toBe(true);
    expect(body.migrated).toEqual(expect.arrayContaining([
      { subdomain: 'assistant', fromScope: '/assistant', toScope: '/@mosetta/assistant', name: 'OPENAI_API_KEY' },
      { subdomain: 'assistant', fromScope: '/assistant', toScope: '/@mosetta/assistant', name: 'ONBOARDING_MODEL' },
      { subdomain: 'assistant', fromScope: '/assistant/chat', toScope: '/@mosetta/assistant/chat', name: 'CHAT_KEY' },
      { subdomain: 'platform', fromScope: '/cabinet', toScope: '/@mosetta/platform', name: 'PLATFORM_PROVIDERS' },
    ]));
    expect(body.migrated.some((m) => m.name === 'ROOT_KEY' || m.name === 'HOST_ONLY' || m.name === 'EXISTING_KEY')).toBe(false);

    // Verify AES-GCM decryption works under the new /@mosetta/* scopes
    const freshReader = new ProjectSecrets(new SqlSecrets(f.sql), aesGcmSealer(() => Promise.resolve(SEAL_KEY)));
    expect(await freshReader.resolve(f.assistantId, '@mosetta/assistant', 'assistant', 'OPENAI_API_KEY')).toBe('sk-live-secret-123');
    expect(await freshReader.resolve(f.assistantId, '@mosetta/assistant', 'chat', 'CHAT_KEY')).toBe('chat-secret-456');
    expect(await freshReader.resolve(f.assistantId, '@mosetta/assistant', 'assistant', 'ONBOARDING_MODEL')).toBe('gpt-4.1-mini');
    expect(await freshReader.resolve(f.assistantId, '@mosetta/assistant', 'assistant', 'EXISTING_KEY')).toBe('keep-existing');
    expect(await freshReader.held(f.assistantId, 'HOST_ONLY')).toBe('host-secret');
    expect(await freshReader.resolve(f.cabinetId, '@mosetta/platform', 'registry', 'PLATFORM_PROVIDERS')).toBe('[{"store":"content"}]');
    expect(HOST_HELD_SCOPE).toBe('/@host');

    // Second invocation is idempotent
    const second = await (await f.callOperatorMigrate('?migrateScopes=1'))!.json() as { ok: boolean; migrated: unknown[] };
    expect(second.ok).toBe(true);
    expect(second.migrated).toEqual([]);
  });

  it('migrates locked workbench* and unlocked pages/prefabs via ?migrateContent=1, syncs manifest.json, and is idempotent', async () => {
    const f = await setupMigrationHarness();

    const seedEntity = (
      projectId: string,
      opts: { readonly kind: 'pages' | 'prefabs'; readonly name: string; readonly locked: number; readonly doc: unknown; readonly pattern: string | null },
    ) => {
      const resourceId = `res_${projectId}_${opts.kind}_${opts.name}`;
      const blob = contentBlobOf(opts.doc);
      f.objectStore.set(`projects/${projectId}/${blob.key}`, { body: new TextDecoder().decode(blob.bytes), etag: '"seed"' });
      f.raw.prepare('INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) VALUES (?, ?, ?, ?, ?, \'common\', 1, \'live\')')
        .run(projectId, resourceId, opts.kind, `${opts.kind}/${opts.name}`, `inc_${resourceId}`);
      f.raw.prepare('INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, deleted) VALUES (?, ?, ?, ?, 1, 2, ?, 0)')
        .run(projectId, resourceId, opts.kind, opts.name, opts.locked);
      f.raw.prepare('INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) VALUES (?, ?, 1, \'published\', ?, ?, ?, \'{}\', 1000)')
        .run(projectId, resourceId, blob.key, blob.sha256, opts.pattern);
      return resourceId;
    };

    f.raw.prepare('INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) VALUES (?, 1, \'1-seed\', \'{"namespace":"platform"}\', 1, 1000)')
      .run(f.cabinetId);
    f.raw.prepare('INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) VALUES (?, 1, \'1-seed\', \'{"namespace":"template"}\', 1, 1000)')
      .run(f.templateId);

    const workbenchId = seedEntity(f.cabinetId, {
      kind: 'pages',
      name: 'workbench',
      locked: 1,
      pattern: '/workbench/{...rest}',
      doc: {
        id: 'workbench',
        reference: `${LEGACY_NS}mosetta-editor_t_component_n_page_v_0_0_1`,
        fallback: `${LEGACY_NS}mosetta-editor_t_component_n_hostFallback_v_0_0_1`,
        pattern: '/workbench/{...rest}',
        children: [
          {
            id: 'wb-prefab',
            reference: `${LEGACY_NS}mosetta-editor_t_prefab_n_workbench_v_live`,
            children: [
              { id: 'wb-home', reference: `${LEGACY_NS}mosetta-editor_t_component_n_workbenchHome_v_0_0_1`, children: [] },
            ],
          },
        ],
      },
    });
    const homeId = seedEntity(f.cabinetId, {
      kind: 'pages',
      name: 'home',
      locked: 0,
      pattern: '/',
      doc: {
        id: 'home',
        reference: `${LEGACY_NS}cabinet_t_component_n_main_v_0_0_1`,
        pattern: '/',
        children: [
          { id: 'theme-node', reference: `${LEGACY_NS}template_t_prefab_n_theme_v_live`, children: [] },
          { id: 'projects-node', reference: `${LEGACY_NS}cabinet_t_component_n_projects_v_0_0_1`, children: [] },
        ],
      },
    });
    const cleanTemplateId = seedEntity(f.templateId, {
      kind: 'pages',
      name: 'alreadyClean',
      locked: 0,
      pattern: '/clean',
      doc: {
        id: 'alreadyClean',
        reference: '@mosetta/editor@0.0.96/page',
        pattern: '/clean',
        children: [],
      },
    });

    const res = await f.callOperatorMigrate('?migrateContent=1');
    expect(res?.status).toBe(200);
    const body = await res!.json() as {
      ok: boolean;
      updated: { id: string; subdomain: string; entities: string[]; revision: number }[];
      skipped: string[];
    };
    expect(body.ok).toBe(true);
    expect(body.updated).toEqual([
      { id: f.cabinetId, subdomain: 'platform', entities: ['pages/home', 'pages/workbench'], revision: 2 },
    ]);
    expect(body.skipped).toEqual(['assistant', 'docs', 'template']);

    // Verify locked workbench entity advanced to rev 2 and prior rev 1 is archived
    const wbVersions = f.raw.prepare('SELECT rev, status, blob_key, roots_entry_json FROM project_content_versions WHERE project_id = ? AND resource_id = ? ORDER BY rev')
      .all(f.cabinetId, workbenchId) as { rev: number; status: string; blob_key: string; roots_entry_json: string }[];
    expect(wbVersions.map((v) => ({ rev: v.rev, status: v.status }))).toEqual([
      { rev: 1, status: 'archived' },
      { rev: 2, status: 'published' },
    ]);
    const migratedWb = JSON.parse(f.objectStore.get(`projects/${f.cabinetId}/${wbVersions[1].blob_key}`)!.body) as {
      reference: string; fallback: string; children: { reference: string; children: { reference: string }[] }[];
    };
    expect(migratedWb.reference).toBe('@mosetta/editor@0.0.96/page');
    expect(migratedWb.fallback).toBe('@mosetta/editor@0.0.96/hostFallback');
    expect(migratedWb.children[0].reference).toBe('@mosetta/editor@live/workbench/prefab');
    expect(migratedWb.children[0].children[0].reference).toBe('@mosetta/editor@0.0.96/workbenchHome');
    expect(JSON.parse(wbVersions[1].roots_entry_json)).toMatchObject({ root: '@mosetta/editor@0.0.96/page' });

    const homeVersions = f.raw.prepare('SELECT rev, status, blob_key FROM project_content_versions WHERE project_id = ? AND resource_id = ? ORDER BY rev')
      .all(f.cabinetId, homeId) as { rev: number; status: string; blob_key: string }[];
    const migratedHome = JSON.parse(f.objectStore.get(`projects/${f.cabinetId}/${homeVersions[1].blob_key}`)!.body) as {
      reference: string; children: { reference: string }[];
    };
    expect(migratedHome.reference).toBe('@mosetta/platform@0.0.46/main');
    expect(migratedHome.children[0].reference).toBe('platform@live/theme/prefab');
    expect(migratedHome.children[1].reference).toBe('@mosetta/platform@0.0.46/projects');

    // Verify manifest.json synced to R2 with revision 2 and zero legacy markers
    const manifestRaw = f.objectStore.get(`projects/${f.cabinetId}/manifest.json`)?.body ?? '';
    expect(manifestRaw).not.toContain(LEGACY_NS);
    expect(JSON.parse(manifestRaw)).toMatchObject({ revision: 2 });

    // Clean entity on template remained at rev 1
    expect(f.raw.prepare('SELECT live_rev, next_rev FROM project_content_entities WHERE project_id = ? AND resource_id = ?')
      .get(f.templateId, cleanTemplateId)).toEqual({ live_rev: 1, next_rev: 2 });

    // Second invocation is idempotent
    const second = await (await f.callOperatorMigrate('?migrateContent=1'))!.json() as { ok: boolean; updated: unknown[]; skipped: string[] };
    expect(second.ok).toBe(true);
    expect(second.updated).toEqual([]);
    expect(second.skipped).toEqual(['assistant', 'docs', 'platform', 'template']);
  });

  it('enforces operatorPermission on cabinetProjectId inside apiEnsurePalette and apiCodeIoPort', async () => {
    const f = await setupMigrationHarness();
    const catalogues = new SqlProjectResourceCatalogues(f.sql);
    const sourceKey = 'd'.repeat(64);
    for (const id of [f.cabinetId, f.docsId]) {
      await catalogues.bindSource(id, (await catalogues.source(id)).sourceGeneration, sourceKey);
    }

    // Grant tenant ownership on docs ONLY (no @mosetta/platform.operate on cabinet)
    f.raw.prepare('INSERT INTO grants (project_id, user_id, role_id) VALUES (?, ?, \'owner\')').run(f.docsId, f.tenant.id);

    const permissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json(EMPTY_STORE_INDEX)), Date.now, 10_000);
    const publishTemplate = [
      { name: 'palette-code', store: 'public-code', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://s3.test', bucket: 'code', prefix: 'projects/{subdomain}/', credentials: { accessKeyId: 'k', secretAccessKey: 's' } } },
      { name: 'palette-private', store: 'private-code', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://s3.test', bucket: 'priv', prefix: 'projects/{subdomain}/', credentials: { accessKeyId: 'k', secretAccessKey: 's' } } },
    ];
    const codeIoConfig: IApiCodeIoConfig = {
      captures: new Map(),
      database: f.sql,
      verifier: f.verifier,
      ttlMs: 10_000,
      providers: (project) => providersFor(f.storeTemplate, project),
      permissions,
      cabinetProjectId: f.cabinetId,
      operatorPermission: '@mosetta/platform.operate',
      sources: { bind: () => Promise.resolve(null), check: () => Promise.reject(new IdentityError('FORBIDDEN')) },
      target: (_project, name) => {
        if (!name.startsWith('palettes/')) return null;
        const brand = name.slice(9);
        const pub = { ...publishTemplate[0], name: `${name}:public-code`, connector: { ...publishTemplate[0].connector, prefix: `palettes/${brand}/` } };
        const priv = { ...publishTemplate[1], name: `${name}:private-code`, connector: { ...publishTemplate[1].connector, prefix: `palettes/${brand}/` } };
        return { public: pub as never, private: priv as never };
      },
    };
    const apiEnv = { IDENTITY_ISSUER: f.policy.issuer, IDENTITY_AUDIENCE: f.policy.audience, IDENTITY_AUTHORITY: f.binding };

    const tenantIdentity = new IdentityApiAccess(new Request('https://api.test/v1/code/palettes/@mosetta/docs/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tenSession.accessToken}` },
    }), apiEnv);
    await expect(apiEnsurePalette(codeIoConfig, tenantIdentity, '@mosetta/docs', 'code.release', { project: 'docs' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(apiCodeIoPort(codeIoConfig, tenantIdentity, { name: 'palettes/@mosetta/docs', palette: '@mosetta/docs', project: 'docs', providers: [], requireClean: false }, 'release.plan', '0'.repeat(64)))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await f.registry.palette('@mosetta/docs')).toBeNull();

    const opIdentity = new IdentityApiAccess(new Request('https://api.test/v1/code/palettes/@mosetta/docs/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${f.opSession.accessToken}` },
    }), apiEnv);
    const ensured = await apiEnsurePalette(codeIoConfig, opIdentity, '@mosetta/docs', 'code.release', { project: 'docs' });
    expect(ensured).toMatchObject({ ok: true });
    expect((await f.registry.palette('@mosetta/docs'))?.projectId).toBe(f.docsId);

    const bound = await apiCodeIoPort(
      codeIoConfig,
      opIdentity,
      { name: 'palettes/@mosetta/docs', palette: '@mosetta/docs', project: 'docs', providers: [], requireClean: false },
      'release.plan',
      '0'.repeat(64),
    );
    expect(bound.caller.current.projectId).toBe(f.docsId);
  });

  it('propagates IDENTITY_UNAVAILABLE (503) in createApiHost when operator check cannot reach identity', async () => {
    const f = await setupMigrationHarness();
    const ready: IPortableApiReady = {
      config: {
        providers: [],
        loader: null,
        providerOrigin: 'https://api.test',
        sessionSecret: null,
        authOrigin: null,
        editPages: [],
        provisioning: null,
        publicOrigin: 'https://api.test',
        people: new Map(),
        translator: null,
        platformDomain: null,
      },
      codeIo: () => {
        throw new Error('codeIo should not be reached');
      },
      runner: null as never,
      targets: new Map(),
      projectRegistry: f.registry,
      cabinetProjectId: f.cabinetId,
      operatorPermission: '@mosetta/platform.operate',
      palettes: {
        template: [
          { name: 'palette-code', store: 'public-code', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://s3.test', bucket: 'code', prefix: 'projects/{subdomain}/', credentials: { accessKeyId: 'k', secretAccessKey: 's' } } },
          { name: 'palette-private', store: 'private-code', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://s3.test', bucket: 'priv', prefix: 'projects/{subdomain}/', credentials: { accessKeyId: 'k', secretAccessKey: 's' } } },
        ],
        registry: f.registry,
        permissions: () => Promise.resolve([]),
      },
      modules: { fullIdOf: () => Promise.resolve('@mosetta/api@0.0.1/code/server') } as never,
      sites: null,
      editorContent: null,
      builder: null,
      registry: 'https://registry.npmjs.org',
    };
    const host = createApiHost(ready, undefined, {
      person: () => Promise.resolve({ id: f.operator.id, via: 'auth', login: 'operator' }),
      caller: () => Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE')),
      bindInvocation: () => Promise.resolve(null),
      sites: () => Promise.resolve([]),
      forward: () => Promise.resolve(new Response(null, { status: 204 })),
    });
    const res = await serveApi(
      new Request('https://api.test/v1/code/palettes/@mosetta/landing/push', {
        method: 'POST',
        headers: { 'x-mosetta-project': 'docs' },
      }),
      host,
    );
    expect(res.status).toBe(503);
  });

  it('applyRegistrySchema reconciles pre-squash 0045..0048 objects idempotently and supports migrate-only stubs', async () => {
    const migrateOnly = await applyRegistrySchema({ migrate: () => Promise.resolve(['0001_init']) });
    expect(migrateOnly).toEqual(['0001_init']);

    const pre0045Sql = REGISTRY_MIGRATIONS[0].sql
      .replace(', dismissed_at INTEGER', '')
      .replace('\n, id TEXT);', ');')
      .replace('\n, palette_id TEXT);', ');')
      .replace(/CREATE TABLE project_domains \([\s\S]*?\);\n\n/, '')
      .replace(/CREATE TABLE project_external_tile_hosts \([\s\S]*?\);\n\n/, '')
      .replace('CREATE INDEX project_domains_by_project ON project_domains(project_id);\n\n', '')
      .replace('CREATE INDEX project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id);\n\n', '')
      .replace('CREATE UNIQUE INDEX tile_palettes_id ON tile_palettes(id);\n', '')
      .replace(
        /CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN[\s\S]*?END;/,
        'CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN SELECT 1; END;',
      );

    const db = new DatabaseSync(':memory:');
    databases.push(db);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.exec(pre0045Sql);
    db.prepare('INSERT INTO _mosetta_migrations (name, applied_at) VALUES (\'0001_init\', \'2026-11-23T00:00:00Z\')').run();
    db.prepare('INSERT INTO projects (id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, namespace) VALUES (\'proj_1\', \'acme\', \'active\', \'shared\', NULL, \'projects/proj_1/\', \'2026-11-23T00:00:00Z\', \'acme\')').run();
    db.prepare('INSERT INTO tile_palettes (brand, project_id, created_at) VALUES (\'acme\', \'proj_1\', \'2026-11-23T00:00:00Z\')').run();

    const first = await applyRegistrySchema(rpcOf(db));
    expect(first).toContain('0045_tile_palettes.id');
    expect(first).toContain('0045_project_io_palette_ensure');
    expect(first).toContain('0046_identity_sessions.dismissed_at');
    expect(first).toContain('0047_project_external_tile_hosts');
    expect(first).toContain('0048_project_domains');
    const row = db.prepare('SELECT id FROM tile_palettes WHERE brand = \'acme\'').get() as { id: string };
    expect(row.id).toMatch(PALETTE_ID_RE);

    expect(await applyRegistrySchema(rpcOf(db))).toEqual([]);
  });

  it('migrates pre-ADR-0093 identity_grants ceilings via ?migrateGrants=1 without exposing secrets and is idempotent', async () => {
    const f = await setupMigrationHarness();
    const apiEnv = { IDENTITY_ISSUER: f.policy.issuer, IDENTITY_AUDIENCE: f.policy.audience, IDENTITY_AUTHORITY: f.binding };
    const cliTokens = await f.manager.open({
      personId: f.operator.id,
      kind: 'program',
      label: 'Legacy CLI',
      grant: {
        id: 'grant_legacy_cli',
        ceiling: [
          { projectId: f.cabinetId, permission: 'cabinet.operate', scopeId: '*' },
          { projectId: f.cabinetId, permission: 'code.release', scopeId: '*' },
          { projectId: f.cabinetId, permission: 'code.edit', scopeId: '*' },
          { projectId: f.assistantId, permission: 'assistant.use', scopeId: '*' },
        ],
      },
    });
    const cliGrantId = 'grant_legacy_cli';

    // Tenant grant with content.read only must not receive @mosetta/platform.operate
    await f.manager.open({
      personId: f.tenant.id,
      kind: 'program',
      label: 'Tenant Reader',
      grant: {
        id: 'grant_tenant_reader',
        ceiling: [{ projectId: f.cabinetId, permission: 'content.read', scopeId: 'common' }],
      },
    });
    const tenantGrantId = 'grant_tenant_reader';

    // Revoked and expired grants are left untouched
    await f.manager.open({
      personId: f.operator.id,
      kind: 'program',
      label: 'Revoked CLI',
      grant: {
        id: 'grant_revoked_cli',
        ceiling: [{ projectId: f.cabinetId, permission: 'cabinet.operate', scopeId: '*' }],
      },
    });
    const revokedGrantId = 'grant_revoked_cli';
    await f.sessions.revokeGrant(revokedGrantId, f.operator.id, Math.floor(Date.now() / 1000));

    const expiredGrantId = 'grant_expired_legacy';
    const nowSec = Math.floor(Date.now() / 1000);
    f.raw.prepare(
      'INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at) VALUES (?, ?, \'program\', ?, \'Expired\', ?, ?, NULL)',
    ).run('sess_expired_legacy', f.operator.id, expiredGrantId, nowSec - 200, nowSec - 10);
    f.raw.prepare(
      'INSERT INTO identity_grants (id, person_id, session_id, kind, audience, ceiling, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, \'program\', ?, ?, ?, ?, NULL)',
    ).run(
      expiredGrantId,
      f.operator.id,
      'sess_expired_legacy',
      f.policy.audience,
      JSON.stringify([{ projectId: f.cabinetId, permission: 'cabinet.operate', scopeId: '*' }]),
      nowSec - 200,
      nowSec - 10,
    );

    // Non-operator is rejected with FORBIDDEN (403)
    await expect(f.callOperatorMigrate('?migrateGrants=1', f.tenSession.accessToken)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Before migration: CLI grant lacks @mosetta/platform.operate & @mosetta/assistant.use
    const cliCaller = (projectId: string, fresh = false) => new IdentityApiAccess(
      new Request('https://api.test/v1/code/platform/plan', { method: 'POST', headers: { authorization: `Bearer ${cliTokens.accessToken}` } }),
      apiEnv,
    ).caller(projectId, fresh ? { fresh: true } : undefined);
    const beforeCabinet = await cliCaller(f.cabinetId);
    expect(new AccessPolicy(f.cabinetId, beforeCabinet.current.scopeIds).can(beforeCabinet.current, '@mosetta/platform.operate', '*')).toBe(false);
    expect(new AccessPolicy(f.cabinetId, beforeCabinet.current.scopeIds).can(beforeCabinet.current, 'code.release', '*')).toBe(true);

    const res = await f.callOperatorMigrate('?migrateGrants=1');
    expect(res?.status).toBe(200);
    const jsonText = await res!.text();
    expect(jsonText).not.toContain(cliTokens.accessToken);
    expect(jsonText).not.toContain(cliTokens.refreshToken);
    expect(jsonText).not.toContain(f.opSession.accessToken);

    const body = JSON.parse(jsonText) as {
      ok: boolean;
      migrated: { grantId: string; projectId: string; addedOperations: string[] }[];
    };
    expect(body.ok).toBe(true);
    expect(body.migrated).toEqual([
      { grantId: cliGrantId, projectId: f.cabinetId, addedOperations: ['@mosetta/platform.operate'] },
      { grantId: cliGrantId, projectId: f.assistantId, addedOperations: ['@mosetta/assistant.use'] },
    ]);

    // After migration (with fresh=true bypassing 10s CurrentProjectAccessCache): GrantCeilings & identity.caller grant @mosetta/platform.operate, @mosetta/assistant.use, and retain code.release/code.edit
    const afterCabinet = await cliCaller(f.cabinetId, true);
    const cabinetPolicy = new AccessPolicy(f.cabinetId, afterCabinet.current.scopeIds);
    expect(cabinetPolicy.can(afterCabinet.current, '@mosetta/platform.operate', '*')).toBe(true);
    expect(cabinetPolicy.can(afterCabinet.current, 'code.release', '*')).toBe(true);
    expect(cabinetPolicy.can(afterCabinet.current, 'code.edit', '*')).toBe(true);

    const afterAssistant = await cliCaller(f.assistantId);
    expect(new AccessPolicy(f.assistantId, afterAssistant.current.scopeIds).can(afterAssistant.current, '@mosetta/assistant.use', '*')).toBe(true);

    const migratedGrant = await f.sessions.grant(cliGrantId);
    expect(GrantCeilings.current(migratedGrant!.ceiling, f.cabinetId, ['common'], [
      ...SITE_PERMISSIONS,
      { name: '@mosetta/platform.operate', target: 'project' },
    ]).map((one) => one.permission)).toEqual(expect.arrayContaining(['@mosetta/platform.operate', 'code.release', 'code.edit']));

    // Untouched tenant, revoked, and expired grants
    expect((await f.sessions.grant(tenantGrantId))!.ceiling).toEqual([
      { projectId: f.cabinetId, permission: 'content.read', scopeId: 'common' },
    ]);
    expect((await f.sessions.grant(revokedGrantId))!.ceiling).toEqual([
      { projectId: f.cabinetId, permission: 'cabinet.operate', scopeId: '*' },
    ]);
    expect((await f.sessions.grant(expiredGrantId))!.ceiling).toEqual([
      { projectId: f.cabinetId, permission: 'cabinet.operate', scopeId: '*' },
    ]);

    // Second invocation is idempotent
    const second = await (await f.callOperatorMigrate('?migrateGrants=1'))!.json() as { ok: boolean; migrated: unknown[] };
    expect(second.ok).toBe(true);
    expect(second.migrated).toEqual([]);
  });

  it('migrates legacy system tile_palettes and palette_attachments via ?migratePalettes=1 while preserving projects.namespace and is idempotent', async () => {
    const f = await setupMigrationHarness();
    const landingId = 'proj_landing';
    const tenantSiteId = 'proj_tenant_site';
    insertSystemProject(f.raw, { id: landingId, subdomain: 'landing', namespace: 'landing', ownerId: f.operator.id });
    insertSystemProject(f.raw, { id: tenantSiteId, subdomain: 'acme-site', namespace: 'acme-site', ownerId: f.tenant.id });

    // Seed legacy system palettes (some with NULL id, some with pal_<hex>, plus duplicate docs/docs-site -> @mosetta/docs)
    f.raw.prepare('INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (NULL, \'cabinet\', ?, \'2026-11-01T00:00:00Z\')').run(f.cabinetId);
    f.raw.prepare('INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (\'pal_11112222333344445555666677778888\', \'landing\', ?, \'2026-11-01T00:00:00Z\')').run(landingId);
    f.raw.prepare('INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (NULL, \'assistant\', ?, \'2026-11-01T00:00:00Z\')').run(f.assistantId);
    f.raw.prepare('INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (NULL, \'docs\', ?, \'2026-11-01T00:00:00Z\')').run(f.docsId);
    f.raw.prepare('INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (NULL, \'docs-site\', ?, \'2026-11-01T00:00:00Z\')').run(f.docsId);

    f.raw.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, \'cabinet\', \'2026-11-01T00:00:00Z\')').run(f.cabinetId);
    f.raw.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, \'landing\', \'2026-11-01T00:00:00Z\')').run(landingId);
    f.raw.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, \'assistant\', \'2026-11-01T00:00:00Z\')').run(f.assistantId);
    f.raw.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, \'docs\', \'2026-11-01T00:00:00Z\')').run(f.docsId);
    f.raw.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, \'docs-site\', \'2026-11-01T00:00:00Z\')').run(f.docsId);
    f.raw.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at, served_by) VALUES (?, \'assistant\', \'2026-11-02T00:00:00Z\', \'https://assistant.test\')').run(tenantSiteId);

    // Non-operator is rejected
    await expect(f.callOperatorMigrate('?migratePalettes=1', f.tenSession.accessToken)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const res = await f.callOperatorMigrate('?migratePalettes=1');
    expect(res?.status).toBe(200);
    const body = await res!.json() as {
      ok: boolean;
      migratedPalettes: { fromBrand: string; toBrand: string; projectId: string; paletteId: string; action: string }[];
      migratedAttachments: { projectId: string; fromBrand: string; toBrand: string; action: string }[];
    };
    expect(body.ok).toBe(true);
    expect(body.migratedPalettes.map((p) => ({ fromBrand: p.fromBrand, toBrand: p.toBrand, action: p.action }))).toEqual([
      { fromBrand: 'assistant', toBrand: '@mosetta/assistant', action: 'migrated' },
      { fromBrand: 'cabinet', toBrand: '@mosetta/platform', action: 'migrated' },
      { fromBrand: 'docs', toBrand: '@mosetta/docs', action: 'migrated' },
      { fromBrand: 'docs-site', toBrand: '@mosetta/docs', action: 'merged' },
      { fromBrand: 'landing', toBrand: '@mosetta/landing', action: 'migrated' },
    ]);
    expect(body.migratedAttachments).toEqual(expect.arrayContaining([
      { projectId: f.cabinetId, fromBrand: 'cabinet', toBrand: '@mosetta/platform', action: 'migrated' },
      { projectId: landingId, fromBrand: 'landing', toBrand: '@mosetta/landing', action: 'migrated' },
      { projectId: f.assistantId, fromBrand: 'assistant', toBrand: '@mosetta/assistant', action: 'migrated' },
      { projectId: f.docsId, fromBrand: 'docs', toBrand: '@mosetta/docs', action: 'migrated' },
      { projectId: f.docsId, fromBrand: 'docs-site', toBrand: '@mosetta/docs', action: 'deduped' },
      { projectId: tenantSiteId, fromBrand: 'assistant', toBrand: '@mosetta/assistant', action: 'migrated' },
    ]));

    // Verify canonical rows exist with valid pal_<hex> IDs and no legacy rows remain
    const palettes = f.raw.prepare('SELECT id, brand, project_id FROM tile_palettes ORDER BY brand')
      .all() as { id: string; brand: string; project_id: string }[];
    expect(palettes.map((p) => p.brand)).toEqual([
      '@mosetta/assistant',
      '@mosetta/docs',
      '@mosetta/landing',
      '@mosetta/platform',
    ]);
    for (const p of palettes) {
      expect(p.id).toMatch(/^pal_[0-9a-f]+$/i);
    }
    expect(palettes.find((p) => p.brand === '@mosetta/landing')?.id).toBe('pal_11112222333344445555666677778888');

    // Verify served_by preserved and attachments migrated cleanly
    const tenantSite = await f.registry.byId(tenantSiteId);
    expect(tenantSite?.palettes).toEqual(['@mosetta/assistant']);
    expect(tenantSite?.servedPalettes).toEqual(['@mosetta/assistant']);

    // Verify projects.namespace stayed unscoped
    const namespaces = f.raw.prepare('SELECT subdomain, namespace FROM projects WHERE subdomain IN (\'platform\', \'docs\', \'landing\', \'assistant\') ORDER BY subdomain')
      .all() as { subdomain: string; namespace: string }[];
    expect(namespaces).toEqual([
      { subdomain: 'assistant', namespace: 'assistant' },
      { subdomain: 'docs', namespace: 'docs' },
      { subdomain: 'landing', namespace: 'landing' },
      { subdomain: 'platform', namespace: 'platform' },
    ]);

    // Second invocation is idempotent
    const second = await (await f.callOperatorMigrate('?migratePalettes=1'))!.json() as {
      ok: boolean;
      migratedPalettes: unknown[];
      migratedAttachments: unknown[];
    };
    expect(second.ok).toBe(true);
    expect(second.migratedPalettes).toEqual([]);
    expect(second.migratedAttachments).toEqual([]);
  });

  it('enforces INTERNAL_SECRET_HEADER on internal migrate route, supports combined ?migrateGrants=1&migratePalettes=1, and handles 404 vs legacy platform/modules.json', async () => {
    const f = await setupMigrationHarness();
    const unauthorizedInternal = await handlePlatformInternalRoutes(
      new Request('https://platform.internal/internal/platform/operator/migrate?migrateGrants=1', { method: 'POST', body: '{}' }),
      {
        internalSecret: INTERNAL_SECRET,
        projectAuthorizationSource: () => ({} as IProjectAuthorizationBinding),
        previewReadConfig: () => portablePlatformPreviewReadConfigOf(f.sql, { storeTemplate: f.storeTemplate, secrets: f.secrets }, 'ticket-key'),
        contentFetch: () => f.contentFetch,
        internalHttp: () => ({ handle: () => Promise.resolve(null) } as unknown as PlatformInternalHttp),
      },
    );
    expect(unauthorizedInternal?.status).toBe(403);

    await f.manager.open({
      personId: f.operator.id,
      kind: 'program',
      label: 'Combined CLI',
      grant: { id: 'grant_combined', ceiling: [{ projectId: f.cabinetId, permission: 'cabinet.operate', scopeId: '*' }] },
    });
    f.raw.prepare('INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (NULL, \'cabinet\', ?, \'2026-11-01T00:00:00Z\')').run(f.cabinetId);
    f.raw.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, \'cabinet\', \'2026-11-01T00:00:00Z\')').run(f.cabinetId);

    const combined = await (await f.callOperatorMigrate('?migrateGrants=1&migratePalettes=1'))!.json() as {
      ok: boolean;
      migrated: { grantId: string }[];
      migratedPalettes: { toBrand: string }[];
      migratedAttachments: { toBrand: string }[];
    };
    expect(combined.ok).toBe(true);
    expect(combined.migrated.map((m) => m.grantId)).toEqual(['grant_combined']);
    expect(combined.migratedPalettes.map((m) => m.toBrand)).toEqual(['@mosetta/platform']);
    expect(combined.migratedAttachments.map((m) => m.toBrand)).toEqual(['@mosetta/platform']);

    // ProjectPermissionCatalogues treats 404 on projects/docs/index.json as empty once projects/platform/index.json is package-native
    const platformDist = [{
      id: '@mosetta/editor@0.0.96/__palette__/distribution',
      reference: { type: 'distribution', namespace: '@mosetta/editor', version: '0.0.96' },
    }];
    const cleanPermissions = new ProjectPermissionCatalogues((input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.startsWith('https://code.test/projects/platform/')) {
        return Promise.resolve(threeTierResponseFor(url.slice('https://code.test/projects/platform/'.length), platformDist));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }, Date.now, 0);
    const snap = await cleanPermissions.snapshot([
      { name: 'platform', source: 'host', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/projects/platform/' } },
      { name: 'palettes/@mosetta/docs:public-code', source: 'docs', palettes: ['@mosetta/docs'], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/projects/docs/' } },
    ]);
    expect(snap.entries.some((e) => e.name === 'code.release')).toBe(true);

    // Legacy array response on index.json causes ProjectPermissionsUnavailable (503)
    const legacyPermissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json([{
      id: `${LEGACY_NS}mosetta-editor_t_distribution_n_mosetta-editor_v_0_0_95`,
      reference: { type: 'distribution', namespace: 'mosetta-editor', version: '0.0.95' },
    }])), Date.now, 0);
    await expect(legacyPermissions.snapshot([
      { name: 'platform', source: 'host', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/projects/platform/' } },
    ])).rejects.toMatchObject({ appErrorType: 'PERMISSIONS_UNAVAILABLE' });
  });
});

describe('managed pages and prefabs of an attached palette', () => {
  it('previews route conflicts in constant SQL and upgrades only the selected, still managed documents', async () => {
    const f = await setupMigrationHarness();
    const project = (await f.registry.byId(f.cabinetId))!;
    const palette = 'article-kit';
    const origin = 'https://code.test/projects/platform/';
    const manifests = new SqlContentManifest(f.sql);
    let queryCount = 0;
    const context = {
      database: { ...f.sql, prepare: (sql: string) => {
        queryCount++;
        return f.sql.prepare(sql);
      } },
      project, providers: providersFor(f.storeTemplate, project), fetch: f.contentFetch, allowServerActions: false,
    };
    const bundle = (version: string, extra = 0) => {
      const component = `${palette}@${version}/main/component`;
      const root = { id: 'root', reference: component, children: [] };
      for (const [file, body] of threeTierStoreFiles([{ id: component, variantSlotSwitch: { settingKey: 'experiment' } }])) f.codeStore.set(origin + file, JSON.stringify(body));
      f.codeStore.set(`${origin}${palette}@${version}/main/main.component.js`, 'export default {}');
      const entries = [
        { kind: 'pages', name: 'blog', document: {
          ...root, pattern: '/blog/{slug}',
          children: [{ id: 'intro', reference: `${palette}@live/intro/prefab`, children: [] }],
        } },
        { kind: 'pages', name: 'topics', document: { ...root, pattern: '/topics', settings: { experiment: 'article-kit:topics' } } },
        { kind: 'prefabs', name: 'card', document: { root } },
        { kind: 'prefabs', name: 'intro', document: { root } },
        ...Array.from({ length: extra }, (_, index) => ({ kind: 'pages', name: 'extra' + index, document: { ...root, pattern: '/extra/' + index } })),
      ];
      return { palette, version, bytes: new TextEncoder().encode(JSON.stringify({ format: 1, palette, version, entries })) };
    };
    const first = bundle('1.0.0');
    const seedIndependent = (name: string, pattern: string) => {
      const resource = 'resource-' + name;
      f.raw.prepare('INSERT INTO resource_ownership VALUES (?, ?, \'pages\', ?, ?, \'common\', 1, \'live\')')
        .run(project.id, resource, 'pages/' + name, 'incarnation-' + name);
      f.raw.prepare('INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev) VALUES (?, ?, \'pages\', ?, 1, 2)')
        .run(project.id, resource, name);
      const blob = contentBlobOf({ id: name, pattern, reference: 'article-kit@1.0.0/main', children: [] });
      f.raw.prepare('INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, created_at_ms) VALUES (?, ?, 1, \'published\', ?, ?, ?, 0)')
        .run(project.id, resource, blob.key, blob.sha256, pattern);
    };
    seedIndependent('article', '/blog/{id}');
    seedIndependent('copy', '/copy');
    const offer = await inspectManagedPalettePages(context, first);
    const smallCount = queryCount;
    expect(offer.entries).toMatchObject([
      { name: 'blog', nameConflict: false, pattern: '/blog/{slug}', routeConflict: true },
      { name: 'topics', nameConflict: false, routeConflict: false },
      { name: 'card', nameConflict: false, routeConflict: false },
      { name: 'intro', nameConflict: false, routeConflict: false },
    ]);
    for (let i = 0; i < 30; i++) seedIndependent('separate' + i, '/separate/' + i);
    queryCount = 0;
    expect((await inspectManagedPalettePages(context, bundle('1.0.0', 30))).entries).toHaveLength(34);
    expect(queryCount).toBe(smallCount);
    expect(queryCount).toBeGreaterThan(0);

    const colliding = { digest: offer.digest, entries: [{ kind: 'pages' as const, name: 'blog' }] };
    await expect(installManagedPalettePages(context, first, colliding)).rejects.toMatchObject({ code: 'ROUTE_IN_USE' });
    const choices = parseManagedPageSelection({
      ...colliding,
      entries: [
        { kind: 'pages', name: 'blog', newName: 'teamBlog', pattern: '/team-blog/{slug}' },
        { kind: 'pages', name: 'topics' },
        { kind: 'prefabs', name: 'card', newName: 'teamCard' },
        { kind: 'prefabs', name: 'intro', newName: 'teamIntro' },
      ],
    });
    expect(await installManagedPalettePages(context, first, choices)).toMatchObject([
      { name: 'teamBlog', pattern: '/team-blog/{slug}', operation: 'add' },
      { name: 'topics', operation: 'add' },
      { name: 'teamCard', operation: 'add' },
      { name: 'teamIntro', operation: 'add' },
    ]);
    const manifest = await manifests.buildManifest(project.id);
    expect(manifest.routes.find((route) => route.name === 'topics')?.variants).toEqual(['article-kit:topics']);
    expect(manifest.routes.find((route) => route.name === 'teamBlog')).not.toHaveProperty('variants');
    expect(await manifests.readEntity(project.id, 'pages', 'teamBlog')).toMatchObject({
      liveRev: 1, locked: true, paletteOrigin: { palette, entry: 'blog', version: '1.0.0', routeOverride: '/team-blog/{slug}' },
    });
    expect((await installManagedPalettePages(context, first, choices)).map((item) => item.operation))
      .toEqual(['unchanged', 'unchanged', 'unchanged', 'unchanged']);

    f.raw.prepare('UPDATE project_content_entities SET locked = 0, palette_origin_json = NULL WHERE project_id = ? AND name = \'topics\'').run(project.id);
    f.raw.prepare('UPDATE project_content_entities SET locked = 0 WHERE project_id = ? AND name = \'teamIntro\'').run(project.id);
    expect(await upgradeManagedPalettePages(context, bundle('2.0.0'))).toMatchObject([
      { name: 'teamBlog', pattern: '/team-blog/{slug}', operation: 'publish' },
      { name: 'teamCard', operation: 'publish' },
    ]);
    expect(await manifests.readEntity(project.id, 'pages', 'teamBlog')).toMatchObject({
      liveRev: 2, paletteOrigin: { version: '2.0.0' }, versions: [{ status: 'archived' }, { status: 'published' }],
    });
    expect(await manifests.readEntity(project.id, 'pages', 'topics')).toMatchObject({ liveRev: 1, locked: false });
    expect(await manifests.readEntity(project.id, 'prefabs', 'teamIntro')).toMatchObject({
      liveRev: 1, locked: false, detachedPrefabOrigin: { entry: 'intro', version: '1.0.0' },
    });
    const updatedBlog = await manifests.readEntity(project.id, 'pages', 'teamBlog');
    const blob = f.objectStore.get(`projects/${project.id}/${updatedBlog!.versions[1].blobKey}`);
    expect(JSON.parse(blob!.body)).toMatchObject({ children: [{ reference: 'platform@live/teamIntro/prefab' }] });
    expect(await manifests.readEntity(project.id, 'pages', 'copy')).toMatchObject({ liveRev: 1, locked: false });
    expect(await manifests.readEntity(project.id, 'pages', 'article')).toMatchObject({ liveRev: 1, locked: false });
  });
});

describe('native managed palette content commands', () => {
  it('lets a publisher inspect the exact release and requires an owner decision before publishing its server page', async () => {
    const f = await setupMigrationHarness();
    const projectId = f.cabinetId;
    const palette = 'native-kit';
    const version = '1.0.0';
    const catalogs = new SqlProjectResourceCatalogues(f.sql);
    const source = await catalogs.source(projectId);
    await catalogs.bindSource(projectId, source.sourceGeneration, 'c'.repeat(64));
    const putCatalog = (origin: string, descriptors: Parameters<typeof threeTierStoreFiles>[0]) => {
      for (const [file, body] of threeTierStoreFiles(descriptors)) f.codeStore.set(origin + file, JSON.stringify(body));
    };
    const publicCode = 'https://code.test/projects/platform/';
    const privateCode = 'https://server-code.test/projects/platform/';
    const moduleId = `${palette}@${version}/hello/server`;
    putCatalog(publicCode, [{ id: `${palette}@${version}/main/component` }]);
    putCatalog(privateCode, [{ id: moduleId, offers: { actions: [{ name: 'hello', capabilities: ['content.read'] }] } }]);
    f.codeStore.set(privateCode + `${palette}@${version}/hello/hello.server.mjs`, 'export default {}');
    f.codeStore.set(publicCode + `${palette}@${version}/site-pages.json`, JSON.stringify({
      format: 1, palette, version, entries: [{
        kind: 'pages', name: 'hello', document: {
          id: 'hello', reference: moduleId, pattern: '/hello',
          endpoint: { kind: 'action', action: 'hello' }, children: [],
        },
      }],
    }));
    const root = rootContentController(projectId, {
      database: f.sql, verifier: f.verifier, ttlMs: 2000, schemas: createContentSchemas(serverSchemaBuilder),
      providers: (project) => providersFor(f.storeTemplate, project),
      permissions: new ProjectPermissionCatalogues(f.contentFetch),
      fetch: f.contentFetch,
    });
    const call = (action: string, input: object = { palette, version }, token = f.opSession.accessToken) => root.handle(
      new Request('https://cabinet.test/__mosetta__/content/commands', {
        method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ action, input }),
      }),
    );
    expect((await call('managedReleaseOffer', { palette, version }, f.tenSession.accessToken)).status).toBe(403);
    const first = await (await call('managedReleaseOffer')).json() as { readonly pages: { readonly digest: string } };
    expect(first).toMatchObject({
      ok: true, serverAllowed: false,
      pages: { entries: [{ kind: 'pages', name: 'hello', serverRequired: true }] },
    });
    const input = { palette, version, pages: { digest: first.pages.digest, entries: [{ kind: 'pages', name: 'hello' }] } };
    expect(await (await call('managedReleaseInstall', input)).json())
      .toMatchObject({ ok: false, code: 'SERVER_APPROVAL_REQUIRED' });
    expect(await new SqlContentManifest(f.sql).readEntity(projectId, 'pages', 'hello')).toBeNull();

    const policies = new SqlPaletteCapabilityStore(f.sql);
    expect(await policies.put(projectId, { source: 'host', palette, version, required: ['content.read'], granted: ['content.read'] }, 0))
      .toMatchObject({ revision: 1 });
    expect(await (await call('managedReleaseOffer')).json()).toMatchObject({ ok: true, serverAllowed: true });
    expect(await (await call('managedReleaseInstall', input)).json()).toEqual({ ok: true, managed: 1 });
    expect(await new SqlContentManifest(f.sql).readEntity(projectId, 'pages', 'hello'))
      .toMatchObject({ locked: true, endpoint: 'action', paletteOrigin: { palette, version }, liveRev: 1 });
  });

  it('upgrades a locked managed route from v1 to v2 via managedReleasePlan and managedReleaseApply without ROUTE_IN_USE while blocking conflicts with other pages', async () => {
    const f = await setupMigrationHarness();
    const projectId = f.cabinetId;
    const publicCode = 'https://code.test/projects/platform/';
    const catalogs = new SqlProjectResourceCatalogues(f.sql);
    const source = await catalogs.source(projectId);
    await catalogs.bindSource(projectId, source.sourceGeneration, 'd'.repeat(64));

    const seedLockedEditorPage = (name: string, pattern: string) => {
      const resource = `res-${name}`;
      const origin = JSON.stringify({ palette: '@mosetta/editor', version: '0.0.189', entry: name });
      f.raw.prepare('INSERT INTO resource_ownership VALUES (?, ?, \'pages\', ?, ?, \'common\', 1, \'live\')')
        .run(projectId, resource, `pages/${name}`, `inc-${name}`);
      f.raw.prepare(
        'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, palette_origin_json) '
        + 'VALUES (?, ?, \'pages\', ?, 1, 2, 1, ?)',
      ).run(projectId, resource, name, origin);
      const blob = contentBlobOf({ id: name, pattern, reference: '@mosetta/editor@0.0.189/page', children: [] });
      f.raw.prepare(
        'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, created_at_ms) '
        + 'VALUES (?, ?, 1, \'published\', ?, ?, ?, 0)',
      ).run(projectId, resource, blob.key, blob.sha256, pattern);
    };
    seedLockedEditorPage('workbench', '/workbench/{...rest}');
    seedLockedEditorPage('workbenchList', '/workbench/{kind}');
    seedLockedEditorPage('workbenchEditor', '/workbench/{kind}/{name}');
    seedLockedEditorPage('workbenchDomains', '/workbench/domains');

    const mediaPalette = '@mosetta/media-library';
    const otherPalette = '@acme/other-media';
    for (const [file, body] of threeTierStoreFiles([
      { id: '@mosetta/editor@0.0.189/page/component' },
      { id: `${mediaPalette}@0.0.2/media/component` },
      { id: `${mediaPalette}@0.0.4/media/component` },
      { id: `${otherPalette}@1.0.0/media/component` },
    ])) {
      f.codeStore.set(publicCode + file, JSON.stringify(body));
    }
    for (const rel of [
      '@mosetta/editor@0.0.189/page/page.component.js',
      `${mediaPalette}@0.0.2/media/media.component.js`,
      `${mediaPalette}@0.0.4/media/media.component.js`,
      `${otherPalette}@1.0.0/media/media.component.js`,
    ]) {
      f.codeStore.set(publicCode + rel, 'export default {}');
    }

    const putSitePages = (palette: string, version: string, name: string, pattern: string) => {
      f.codeStore.set(`${publicCode}${palette}@${version}/site-pages.json`, JSON.stringify({
        format: 1,
        palette,
        version,
        entries: [{
          kind: 'pages',
          name,
          document: {
            id: name,
            reference: '@mosetta/editor@0.0.189/page',
            pattern,
            children: [{ id: 'media-root', reference: `${palette}@${version}/media`, children: [] }],
          },
        }],
      }));
    };
    putSitePages(mediaPalette, '0.0.2', 'workbenchMedia', '/workbench/media');
    putSitePages(mediaPalette, '0.0.4', 'workbenchMedia', '/workbench/media');
    putSitePages(otherPalette, '1.0.0', 'otherMedia', '/workbench/media');

    const root = rootContentController(projectId, {
      database: f.sql, verifier: f.verifier, ttlMs: 2000, schemas: createContentSchemas(serverSchemaBuilder),
      providers: (project) => providersFor(f.storeTemplate, project),
      permissions: new ProjectPermissionCatalogues(f.contentFetch),
      fetch: f.contentFetch,
    });
    const call = (action: string, input: object) => root.handle(
      new Request('https://cabinet.test/__mosetta__/content/commands', {
        method: 'POST',
        headers: { authorization: `Bearer ${f.opSession.accessToken}` },
        body: JSON.stringify({ action, input }),
      }),
    );

    // Install v1 (0.0.2) on /workbench/media
    const offerV1 = await (await call('managedReleaseOffer', { palette: mediaPalette, version: '0.0.2' })).json() as {
      readonly ok: boolean;
      readonly pages: { readonly digest: string; readonly entries: readonly { readonly name: string; readonly routeConflict: boolean }[] };
    };
    expect(offerV1.ok).toBe(true);
    expect(offerV1.pages.entries[0]).toMatchObject({ name: 'workbenchMedia', routeConflict: false });
    const installV1 = await (await call('managedReleaseInstall', {
      palette: mediaPalette,
      version: '0.0.2',
      pages: { digest: offerV1.pages.digest, entries: [{ kind: 'pages', name: 'workbenchMedia' }] },
    })).json();
    expect(installV1).toEqual({ ok: true, managed: 1 });

    // Upgrade v1 -> v2 (0.0.4) on the same /workbench/media route via managedReleasePlan + managedReleaseApply
    const planV2 = await (await call('managedReleasePlan', { palette: mediaPalette, version: '0.0.4' })).json();
    expect(planV2).toEqual({ ok: true, managed: 1 });
    const applyV2 = await (await call('managedReleaseApply', { palette: mediaPalette, version: '0.0.4' })).json();
    expect(applyV2).toEqual({ ok: true, managed: 1 });

    const upgraded = await new SqlContentManifest(f.sql).readEntity(projectId, 'pages', 'workbenchMedia');
    expect(upgraded).toMatchObject({
      locked: true,
      liveRev: 2,
      paletteOrigin: { palette: mediaPalette, version: '0.0.4', entry: 'workbenchMedia' },
      versions: [
        { rev: 1, status: 'archived', pattern: '/workbench/media' },
        { rev: 2, status: 'published', pattern: '/workbench/media' },
      ],
    });
    const v2Blob = f.objectStore.get(`projects/${projectId}/${upgraded!.versions[1].blobKey}`);
    expect(JSON.parse(v2Blob!.body)).toMatchObject({
      pattern: '/workbench/media',
      children: [{ reference: `${mediaPalette}@0.0.4/media` }],
    });

    // Negative: another palette trying to occupy /workbench/media must still fail with ROUTE_IN_USE
    const conflictOffer = await (await call('managedReleaseOffer', { palette: otherPalette, version: '1.0.0' })).json() as {
      readonly ok: boolean;
      readonly pages: { readonly digest: string; readonly entries: readonly { readonly name: string; readonly routeConflict: boolean }[] };
    };
    expect(conflictOffer.pages.entries[0]).toMatchObject({ name: 'otherMedia', routeConflict: true });
    const conflictInstall = await (await call('managedReleaseInstall', {
      palette: otherPalette,
      version: '1.0.0',
      pages: { digest: conflictOffer.pages.digest, entries: [{ kind: 'pages', name: 'otherMedia' }] },
    })).json();
    expect(conflictInstall).toEqual({
      ok: false,
      code: 'ROUTE_IN_USE',
      message: 'Route already occupied: /workbench/media',
    });

    // Negative: upgrading a different palette onto a route already owned by workbenchMedia must fail with ROUTE_IN_USE
    putSitePages(otherPalette, '1.0.0', 'otherMedia', '/workbench/other-media');
    const cleanOffer = await (await call('managedReleaseOffer', { palette: otherPalette, version: '1.0.0' })).json() as {
      readonly pages: { readonly digest: string };
    };
    expect(await (await call('managedReleaseInstall', {
      palette: otherPalette,
      version: '1.0.0',
      pages: { digest: cleanOffer.pages.digest, entries: [{ kind: 'pages', name: 'otherMedia' }] },
    })).json()).toEqual({ ok: true, managed: 1 });
    for (const [file, body] of threeTierStoreFiles([
      { id: '@mosetta/editor@0.0.189/page/component' },
      { id: `${mediaPalette}@0.0.2/media/component` },
      { id: `${mediaPalette}@0.0.4/media/component` },
      { id: `${otherPalette}@1.0.0/media/component` },
      { id: `${otherPalette}@2.0.0/media/component` },
    ])) {
      f.codeStore.set(publicCode + file, JSON.stringify(body));
    }
    f.codeStore.set(`${publicCode}${otherPalette}@2.0.0/media/media.component.js`, 'export default {}');
    putSitePages(otherPalette, '2.0.0', 'otherMedia', '/workbench/media');
    expect(await (await call('managedReleaseApply', { palette: otherPalette, version: '2.0.0' })).json()).toEqual({
      ok: false,
      code: 'ROUTE_IN_USE',
      message: 'Route already occupied: /workbench/media',
    });
    expect(await new SqlContentManifest(f.sql).readEntity(projectId, 'pages', 'workbenchMedia'))
      .toMatchObject({ liveRev: 2, paletteOrigin: { palette: mediaPalette, version: '0.0.4' } });
  });
});

describe('ordinary content publication with a pinned external catalog', () => {
  it('accepts a pinned public component when a user publishes an editable page', async () => {
    const f = await setupMigrationHarness();
    const id = f.cabinetId;
    const palette = 'external-blog-kit';
    const version = '1.0.0';
    const reference = `${palette}@${version}/main`;
    const pin = { palette, version, integrity: 'sha256-' + btoa('z'.repeat(32)) };
    const catalogues = new SqlProjectResourceCatalogues(f.sql);
    const source = await catalogues.source(id);
    await catalogues.bindSource(id, source.sourceGeneration, 'c'.repeat(64));
    const project = (await f.registry.byId(id))!;
    const providers = (target: Parameters<typeof providersFor>[1]) => providersFor(f.storeTemplate, target);
    const store = externalReadStore(providers(project), f.contentFetch)!;
    f.codeStore.set('https://code.test/projects/platform/index.json', JSON.stringify(EMPTY_STORE_INDEX));
    const descriptor = {
      id: reference + '/component', integrity: pin.integrity,
      reference: { namespace: palette, version, name: 'main', type: 'component' },
    };
    for (const [file, body] of threeTierStoreFiles([descriptor])) {
      await putExternalFile(store, pin, { key: 'public/' + file, bytes: JSON.stringify(body) });
    }
    const attached = await f.registry.externalTileHosts.add(id, { url: 'https://code.test/external-kit/', pin });
    expect(attached).toMatchObject({ ok: true });

    const root = rootContentController(id, {
      database: f.sql, verifier: f.verifier, ttlMs: 2000, schemas: createContentSchemas(serverSchemaBuilder),
      providers, permissions: new ProjectPermissionCatalogues(f.contentFetch), fetch: f.contentFetch,
    });
    const call = (action: string, input: object) => root.handle(new Request('https://cabinet.test/__mosetta__/content/commands', {
      method: 'POST', headers: { authorization: `Bearer ${f.opSession.accessToken}` }, body: JSON.stringify({ action, input }),
    }));
    const created = await (await call('create', {
      kind: 'pages', name: 'userArticle', scopeId: 'common',
      document: { id: 'userArticle', reference, pattern: '/user-article', children: [] },
    })).json() as { readonly target: unknown; readonly draftId: string };
    expect(created).toMatchObject({ ok: true });
    expect(await (await call('publish', { target: created.target, draftId: created.draftId })).json()).toEqual({ ok: true, live: 1 });
  });
});
