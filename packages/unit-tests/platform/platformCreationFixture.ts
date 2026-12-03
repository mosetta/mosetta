import { mediaStorageFingerprint } from '../../tenancy/src/tenancy';
import type { IProjectRecord } from '../../tenancy/src/tenancy';
import { DatabaseSync } from 'node:sqlite';
import { afterEach } from 'vitest';
import { z } from 'zod';
import { createContentSchemas, contentBlobOf } from '../../content/src/content';
import { MANIFEST_PATH } from '../../content/src/manifest';
import type { ISiteManifest } from '../../content/src/manifest';
import { rootsEntryOf } from '../../content/src/roots';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import { PortableRootProjectCreation } from '../../host-platform/src/authorities';
import { MediaBindingAllocator, MediaPublicationGuard } from '../../media/src/media';
import { SERVICE_IO_INTERNAL_MIGRATIONS, SERVICE_TECHNICAL_INTERNAL_MIGRATIONS } from '../../services/src/services';
import { PlatformActor } from '../../host-platform/src/authorities';
import { RootSourcePolicies } from '../../host-platform/src/authorities';
import { SqlRootSourcePolicies, rootSourcePinId } from '../../tenancy/src/identity/sqlSourcePolicies';
import { SqlProjectCreations } from '../../tenancy/src/projects/sqlProjectCreations';
import { SqlProjectTemplateSources } from '../../tenancy/src/projects/sqlTemplateSources';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import type { IProjectCreationIntent } from '../../tenancy/src/projects/model';
import type { ISqlDatabase } from '../../tenancy/src/sql';
import type { IDatabaseRpc, IDatabaseQuery } from '../../server-action/src/server/database';
import type { IStoreConnector } from '../../stores/src/stores';
import { authorityFixture } from './contentExecutorFixture';
import { threeTierResponseFor } from '../catalogFixture';

const internals: DatabaseSync[] = []; afterEach(()=>{
  for (const db of internals.splice(0))db.close();
});
const pageReference = 'project@1.0.0/Page';
export async function creationFixture(program = false) {
  const f = await authorityFixture(0, program); await f.registry.setProjectLimit(f.person, 4);
  const pin = { moduleId: '@mosetta/cabinet@1.0.0/projects/server', path: 'projects.js', provider: 'cabinet', integrity: 'sha256-' + btoa('a'.repeat(32)), sourceUrl: 'https://code.test/cabinet/projects.js' };
  const pinId = await rootSourcePinId(pin); f.db.prepare('INSERT INTO root_source_deployments VALUES (?,?,?)').run('creation-deployment', 1, 1);
  f.db.prepare('INSERT INTO root_source_pins VALUES (?,?,?,?,?,?,?,?,?)').run('creation-deployment', 'platform', pinId, pin.moduleId, pin.path, pin.provider, pin.integrity, pin.sourceUrl, 1);
  const policies = new RootSourcePolicies(()=>new SqlRootSourcePolicies(f.sql), { deploymentId: 'creation-deployment', pins: { platform: [pin] } });
  const bound = await policies.bind({ moduleId: pin.moduleId, source: { store: 'provider-private', path: pin.path, provider: pin.provider, integrity: pin.integrity }, endpoint: null, sourceUrl: pin.sourceUrl }, 'platform');
  if (!bound) throw new Error('Expected source admission');
  const actor = new PlatformActor(f.tokens.accessToken, f.verifier, f.sql, bound, policies);
  const ledger = (database: ISqlDatabase = f.sql)=>new SqlProjectCreations(database, { authorize: async ()=>({ proof: (await actor.identity(true)).proof, sourcePolicy: bound.seal }), io: operation=>actor.io(operation, true) });
  const objects = new Map<string, { body: string; etag: string }>(); let version = 0;
  const calls: { method: string; key: string }[] = []; let before: ((method: string, key: string) => Promise<void> | void) | undefined; let after: ((method: string, key: string) => Promise<void> | void) | undefined;
  const keyOf = (key: string)=>'bucket/' + f.projectId + '/' + key;
  const seed = (key: string, body: unknown)=>objects.set(keyOf(key), { body: JSON.stringify(body), etag: '"seed"' });
  const http: typeof fetch = async (input, init)=>{
    const request = new Request(input, init); const url = new URL(request.url); const method = request.method;
    if (url.hostname === 'code.test') return threeTierResponseFor(url.pathname, [{ id: pageReference, reference: { namespace: 'project', name: 'Page', type: 'component', version: '1.0.0' } }]);
    const key = decodeURIComponent(url.pathname.slice(1)); calls.push({ method, key }); await before?.(method, key);
    let response: Response;
    if (url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const xml = [...objects].filter(([one])=>one.startsWith('bucket/' + prefix)).map(([one, value])=>`<Contents><Key>${one.slice(7)}</Key><Size>${new TextEncoder().encode(value.body).length}</Size><ETag>${value.etag}</ETag></Contents>`).join('');
      response = new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${xml}</ListBucketResult>`);
    } else if (method === 'GET' || method === 'HEAD') {
      const value = objects.get(key); response = value ? new Response(method === 'HEAD' ? null : value.body, { headers: { etag: value.etag } }) : new Response(null, { status: 404 });
    } else if (method === 'PUT') {
      const held = objects.get(key); if (request.headers.get('if-none-match') === '*' && held || request.headers.get('if-match') && request.headers.get('if-match') !== held?.etag)response = new Response(null, { status: 412 });
      else {
        objects.set(key, { body: await request.text(), etag: '"' + (++version) + '"' }); response = new Response(null, { status: 204 });
      }
    } else if (method === 'DELETE') {
      objects.delete(key); response = new Response(null, { status: 204 });
    } else throw new Error('Unexpected storage method ' + method);
    await after?.(method, key); return response;
  };
  const schemas = createContentSchemas(z);
  const mediaProfile = { id: 'creation-managed', endpoint: 'https://storage.test/', privateBucket: 'bucket', publicBucket: 'public-bucket', publicBase: 'https://public.test/' };
  const providers = (project: { id: string; storage: { prefix: string } }): IStoreConnector[]=>[
    { name: 'code', source: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } },
    { name: 'media-public', store: 'media', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://storage.test/', bucket: 'public-bucket', prefix: project.storage.prefix, credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' } } },
    { name: 'media-web', store: 'media', intent: 'read', connector: { transport: 'web', url: 'https://public.test/' + project.storage.prefix } },
    { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://storage.test/', bucket: 'bucket', prefix: project.id === f.projectId ? f.projectId + '/' : project.storage.prefix, credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' } } }];
  const dbs = new Map<string, DatabaseSync>();
  const rpc = (id: string): IDatabaseRpc=>{
    let db = dbs.get(id); if (!db) {
      db = new DatabaseSync(':memory:'); dbs.set(id, db); internals.push(db);
    } const database = db;
    const query = (sql: string, params: readonly unknown[]): IDatabaseQuery=>{
      const statement = database.prepare(sql); if (statement.columns().length) {
        const result = statement.all(...params as never[]); const columns = statement.columns().map(column=>column.name); return { columns, rows: result.map(row=>columns.map(name=>row[name])), changes: 0, lastRowId: 0, rowsRead: result.length, rowsWritten: 0 };
      }
      const done = statement.run(...params as never[]); return { columns: [], rows: [], changes: Number(done.changes), lastRowId: Number(done.lastInsertRowid), rowsRead: 0, rowsWritten: Number(done.changes) };
    };
    return { query: (sql, params)=>Promise.resolve(query(sql, params)), batch: statements=>{
      database.exec('BEGIN'); try {
        const result = statements.map(one=>query(one.sql, one.params)); database.exec('COMMIT'); return Promise.resolve(result);
      } catch (error) {
        database.exec('ROLLBACK'); return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }, migrate: migrations=>{
      database.exec('BEGIN');
      try {
        database.exec('CREATE TABLE IF NOT EXISTS _mosetta_migrations(name TEXT PRIMARY KEY,applied_at TEXT NOT NULL)'); const applied: string[] = [];
        for (const migration of migrations) if (!database.prepare('SELECT 1 FROM _mosetta_migrations WHERE name=?').get(migration.name)) {
          database.exec(migration.sql); database.prepare('INSERT INTO _mosetta_migrations VALUES(?,?)').run(migration.name, new Date().toISOString()); applied.push(migration.name);
        }
        database.exec('COMMIT'); return Promise.resolve(applied);
      } catch (error) {
        database.exec('ROLLBACK'); return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    } };
  };
  const internal = { PROJECT_INTERNAL_DATABASE: { idFromName: (id: string)=>id, get: (id: unknown)=>{
    if (typeof id !== 'string') throw new Error('Expected id'); return rpc(id);
  } } };
  const runtime = { mediaProfile, database: f.sql, verifier: f.verifier, ttlMs: 0, providers, permissions: new ProjectPermissionCatalogues(http, Date.now, 0), sourcePolicy: policies,
    internal,
    internalDatabase: (projectId: string) => internal.PROJECT_INTERNAL_DATABASE.get(internal.PROJECT_INTERNAL_DATABASE.idFromName(projectId)),
    createMediaBinding: (project: IProjectRecord, projectProviders: readonly IStoreConnector[]) => MediaBindingAllocator.create({ profileInput: mediaProfile, project, providers: projectProviders }),
    assertPublishedMedia: (database: ISqlDatabase, projectId: string, document: unknown) => new MediaPublicationGuard(database).assertPublished(projectId, document),
    internalMigrations: [...SERVICE_IO_INTERNAL_MIGRATIONS, ...SERVICE_TECHNICAL_INTERNAL_MIGRATIONS],

    templateEntities: [{ kind: 'prefabs' as const, name: 'banner' }, { kind: 'pages' as const, name: 'home', locked: true }], templateSubdomain: 'project', configurationId: 'creation-fixture-v1', storageBucket: null, newcomerLimit: 1, schemas,
    catalogue: { descriptors: ()=>Promise.resolve([{ id: pageReference, reference: { namespace: 'project', name: 'Page', type: 'component', version: '1.0.0' } }]) }, fetch: http };
  const creation = (database: ISqlDatabase = f.sql)=>new PortableRootProjectCreation(f.tokens.accessToken, bound, { ...runtime, database });
  const intent = async (name: string, requestId = 'request-' + name): Promise<IProjectCreationIntent> => {
    const project: IProjectRecord = { id: crypto.randomUUID(), namespace: name, subdomain: name, status: 'active', ready: false, mode: 'shared', storage: { bucket: null, prefix: 'new/' + name + '/' }, createdAt: new Date().toISOString() };
    const physical = { projectId: project.id, profileId: mediaProfile.id, endpoint: mediaProfile.endpoint, privateBucket: mediaProfile.privateBucket, privatePrefix: project.storage.prefix, publicBucket: mediaProfile.publicBucket, publicPrefix: project.storage.prefix, publicBase: mediaProfile.publicBase + project.storage.prefix };
    const mediaBinding = { ...physical, bindingId: crypto.randomUUID(), physicalFingerprint: await mediaStorageFingerprint(physical) };
    return { mediaBinding, id: crypto.randomUUID(), requestId, requestDigest: 'd'.repeat(64), request: { subdomain: name }, project, template: await new SqlProjectTemplateSources(f.sql, operation => actor.io(operation, true)).select('project'), sourceKey: 'e'.repeat(64), newcomerLimit: 1 };
  };
  let seeded = false;
  let templateManifest: ISiteManifest | null = null;
  async function template() {
    if (seeded) return; seeded = true;
    await new SqlResourceOwnership(f.sql).seed([
      { projectId: f.projectId, resourceId: 'prefab', incarnation: 'prefab-1', kind: 'prefabs', lookupKey: 'prefabs/banner', scopeId: 'common', accessVersion: 1 },
      { projectId: f.projectId, resourceId: 'page', incarnation: 'page-1', kind: 'pages', lookupKey: 'pages/home', scopeId: 'common', accessVersion: 1 },
      { projectId: f.projectId, resourceId: 'draft', incarnation: 'draft-1', kind: 'pages', lookupKey: 'pages/unpublished', scopeId: 'common', accessVersion: 1 }]);
    const bannerDoc = { root: { id: 'banner', reference: pageReference, children: [], settings: { text: 'project@live/banner/prefab' } } };
    const homeDoc = { id: 'home', reference: pageReference, pattern: '/', children: [{ id: 'block', reference: 'project@live/banner/prefab', children: [] }], settings: { text: 'project@live/banner/prefab' } };
    const bannerBlob = contentBlobOf(bannerDoc);
    const homeBlob = contentBlobOf(homeDoc);
    seed(bannerBlob.key, bannerDoc);
    seed(homeBlob.key, homeDoc);
    templateManifest = {
      version: 1,
      revision: 1,
      generation: 'template-gen-1',
      config: { namespace: 'project' },
      icon: null,
      routes: [{ pattern: '/', name: 'home', rev: 1, blob: homeBlob.key }],
      gone: [],
      prefabs: { banner: { rev: 1, blob: bannerBlob.key, type: 'unit' } },
      roots: {
        v: 1,
        pages: { home: rootsEntryOf('pages', homeDoc) },
        prefabs: { banner: rootsEntryOf('prefabs', bannerDoc) },
      },
    };
    seed(MANIFEST_PATH, templateManifest);
    for (const key of ['pages/orphan/page.json', 'pages/home/drafts/private.json', 'conversations/someone/index.json', 'task.json', 'onboarding.json', 'resourcesSeed.json', 'archive/private.json', 'unknown.json']) seed(key, { private: key });
  }
  await template();
  return { ...f, actor, ledger, intent, template, templateManifest: () => templateManifest!, creation, runtime, policies, bound, objects, calls, dbs, before: (hook: typeof before)=>{
    before = hook;
  }, after: (hook: typeof after)=>{
    after = hook;
  } };
}
