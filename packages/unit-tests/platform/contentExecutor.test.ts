import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { createContentSchemas, HostContentMutations, MANIFEST_PATH, parseSiteManifest } from '../../content/src/content';
import type { IContentMutationTarget, ISiteManifest, TContentMutationResult } from '../../content/src/content';
import { PatternRouter } from '../../server/src/Router';
import { RootContentController, RootContentExecutor } from '../../host-platform/src/authorities';
import type { TContentPhysicalGate } from '../../host-platform/src/authorities';
import { contentStoreBinding } from '../../host-platform/src/authorities';
import { authorityFixture } from './contentExecutorFixture';
import { FixedCredentialResourceAuthority } from '../../host-platform/src/authorities';
import { IdentityError, IdentitySessionManager } from '../../identity/src/identity';
import { SqlContentManifest } from '../../tenancy/src/resources/sqlContentManifest';
import type { ISqlDatabase } from '../../tenancy/src/sql';
import type { IStoreCapability, IListedObject, IPutMeta } from '../../stores/src/stores';

const reference = 'project@1.0.0/Page';
const page = (pattern = '/article', seq?: number) => ({ id: 'root', reference, pattern, children: [], ...(seq === undefined ? {} : { seq }) });

class MemoryContentStore implements IStoreCapability {
  readonly data = new Map<string, { body: string; etag: string }>();

  readonly calls: { method: string; key: string }[] = [];

  beforeGet?: (key: string) => Promise<void>;

  beforePut?: (key: string) => Promise<void>;

  afterPut?: (key: string) => void;

  #version = 0;

  async get(key: string): Promise<Response> {
    this.calls.push({ method: 'get', key });
    await this.beforeGet?.(key);
    const held = this.data.get(key);
    return held ? new Response(held.body, { headers: { etag: held.etag } }) : new Response(null, { status: 404 });
  }

  conditionalGet(key: string, _etag: string | null): Promise<Response> {
    return this.get(key);
  }

  list(prefix: string): Promise<IListedObject[]> {
    this.calls.push({ method: 'list', key: prefix });
    return Promise.resolve([...this.data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, etag: value.etag, size: new TextEncoder().encode(value.body).length })));
  }

  async put(key: string, body: string | Uint8Array, meta: IPutMeta = {}): Promise<Response> {
    this.calls.push({ method: 'put', key });
    await this.beforePut?.(key);
    const held = this.data.get(key);
    if ((meta.ifNoneMatch === '*' && held) || (meta.ifMatch && meta.ifMatch !== held?.etag)) {
      return new Response(null, { status: 412 });
    }
    const etag = `"${++this.#version}"`;
    this.data.set(key, { body: typeof body === 'string' ? body : new TextDecoder().decode(body), etag });
    this.afterPut?.(key);
    return new Response(null, { status: 204, headers: { etag } });
  }

  delete(key: string): Promise<Response> {
    this.calls.push({ method: 'delete', key });
    this.data.delete(key);
    return Promise.resolve(new Response(null, { status: 204 }));
  }

  json(key: string): unknown {
    return JSON.parse(this.data.get(key)!.body) as unknown;
  }
}

function okay<T extends object>(result: TContentMutationResult<T>): T {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('Expected typed success');
  return result;
}

async function fixture() {
  const f = await authorityFixture(10_000, false);
  const store = new MemoryContentStore();
  const manifests = new SqlContentManifest(f.sql);
  const open = (gate: TContentPhysicalGate): IStoreCapability => ({
    get: (key) => gate(`https://memory.invalid/${key}`, undefined, () => store.get(key)),
    conditionalGet: (key, etag) => gate(`https://memory.invalid/${key}`, { headers: etag ? { 'if-none-match': etag } : {} }, () => store.conditionalGet(key, etag)),
    list: async (prefix) => {
      const response = await gate(`https://memory.invalid/?prefix=${encodeURIComponent(prefix)}`, undefined, async () => Response.json(await store.list(prefix)));
      return response.json() as Promise<IListedObject[]>;
    },
    put: (key, body, meta) => gate(`https://memory.invalid/${key}`, {
      method: 'PUT',
      body: typeof body === 'string' ? body : body as BodyInit,
      headers: { ...(meta?.ifMatch ? { 'if-match': meta.ifMatch } : {}), ...(meta?.ifNoneMatch ? { 'if-none-match': meta.ifNoneMatch } : {}) },
    }, () => store.put(key, body, meta)),
    delete: (key) => gate(`https://memory.invalid/${key}`, { method: 'DELETE' }, () => store.delete(key)),
  });
  const source = await f.catalogue.source(f.projectId);
  const make = (authority = f.root.authority, generation = source.sourceGeneration, assertPublishedMedia?: (document: unknown) => Promise<void>) => new RootContentExecutor({
    database: f.sql,
    authority,
    assertPublishedMedia,
    assertCopyRead: () => Promise.resolve(),
    binding: { projectId: f.projectId, sourceKey: f.sourceKey, sourceGeneration: generation, open },
    schemas: createContentSchemas(z),
    catalogue: { descriptors: () => Promise.resolve([{ id: reference, reference: { namespace: 'project', name: 'Page', type: 'component', version: '1.0.0' } }]) },
  });
  const executor = make();
  async function create(name = 'article', document: unknown = page()) {
    return okay(await executor.create({ kind: 'pages', name, scopeId: 'common', document }));
  }
  return { ...f, store, manifests, open, make, executor, create };
}

describe('typed Root content mutations', () => {
  it('creates, forks, saves and discards drafts in SQLite over immutable content-addressed blobs', async () => {
    const f = await fixture();
    const created = await f.create();
    const initial = (await f.manifests.readEntity(f.projectId, 'pages', 'article'))!;
    expect(initial.meta).toMatchObject({ scopeId: 'common', accessVersion: 1, live: null });
    expect(initial.drafts).toHaveLength(1);
    expect(initial.drafts[0]).toMatchObject({ draftId: created.draftId, seq: 1 });
    expect(f.store.json(initial.drafts[0].blobKey)).toMatchObject({ seq: 1 });

    expect(await f.executor.save({ target: created.target, draftId: created.draftId, document: page('/article', 2) })).toEqual({ ok: true });
    const afterSave = (await f.manifests.readDraft(f.projectId, 'pages', 'article', created.draftId))!;
    expect(afterSave.seq).toBe(2);
    expect(f.store.json(afterSave.blobKey)).toMatchObject({ seq: 2 });

    const forked = okay(await f.executor.fork({ target: created.target, source: { document: page('/copy') } }));
    expect(forked.draftId).not.toBe(created.draftId);
    expect(await f.executor.discard({ target: created.target, draftId: forked.draftId })).toEqual({ ok: true });
    expect(await f.manifests.readDraft(f.projectId, 'pages', 'article', forked.draftId)).toBeNull();
    expect(JSON.stringify(created)).not.toMatch(/nonce|authority|plan|recovery|document|seq/);
    expect(JSON.stringify(f.executor)).toBe('{}');
  });

  it('projects only the variant IDs named by the published tile descriptors onto each route', async () => {
    const f = await fixture();
    const switchRef = '@acme/geo-kit@1.2.3/Gate';
    const ids = ['@acme/geo-kit:eu_promo', '@mosetta/experiments:pricing_split'];
    const doc = {
      ...page(), ssr: true, settings: { selector: 'other:plain' },
      children: [ids[1], ids[0], ids[0], 'bad:key,next=value'].map((selector, index) => ({
        id: 'item' + index, reference: switchRef, settings: { selector }, ssr: index !== 0, children: [],
      })),
    };
    const made = await f.create('article', doc);
    const source = await f.catalogue.source(f.projectId);
    const executor = new RootContentExecutor({
      database: f.sql,
      authority: f.root.authority,
      binding: { projectId: f.projectId, sourceKey: f.sourceKey, sourceGeneration: source.sourceGeneration, open: f.open },
      schemas: createContentSchemas(z),
      catalogue: { descriptors: () => Promise.resolve([
        { id: reference, reference: { namespace: 'project', name: 'Page', type: 'component', version: '1.0.0' } },
        {
          id: switchRef + '/component', variantSlotSwitch: { settingKey: 'selector' },
          reference: { namespace: '@acme/geo-kit', name: 'Gate', type: 'component', version: '1.2.3' },
        },
      ]) },
    });
    okay(await executor.publish({ target: made.target, draftId: made.draftId }));
    const raw = f.store.json(MANIFEST_PATH) as ISiteManifest;
    expect(raw.routes[0].variants).toEqual(ids);
    expect(raw.roots.pages.article).not.toHaveProperty('variants');
    expect(parseSiteManifest(raw)).toEqual(raw);
    expect(await f.manifests.liveRoutes(f.projectId)).toEqual(raw.routes);
    expect(f.store.json(raw.routes[0].blob)).toEqual(doc);
  });

  it('publishes a page and API endpoint into manifest.json and immutable blobs', async () => {
    const f = await fixture();
    const created = await f.create();
    expect(await f.executor.publish({ target: created.target, draftId: created.draftId })).toEqual({ ok: true, live: 1 });
    const entity = (await f.manifests.readEntity(f.projectId, 'pages', 'article'))!;
    expect(entity.meta).toMatchObject({ live: 1, versions: { 1: 'published' } });
    expect(entity.drafts).toEqual([]);
    const manifest1 = f.store.json(MANIFEST_PATH) as ISiteManifest;
    expect(manifest1.revision).toBe(1);
    expect(manifest1.routes).toEqual([{ pattern: '/article', name: 'article', rev: 1, blob: entity.versions[0].blobKey }]);
    expect(manifest1.roots).toMatchObject({ pages: { article: { root: reference } } });

    const api = await f.create('endpoint', { ...page('/feed'), reference: 'project@1.0.0/Api/server', endpoint: { kind: 'handler', handler: 'feed' } });
    expect(await f.executor.publish({ target: api.target, draftId: api.draftId })).toEqual({ ok: true, live: 1 });
    const manifest2 = f.store.json(MANIFEST_PATH) as ISiteManifest;
    expect(manifest2.revision).toBe(2);
    expect(manifest2.routes.find((r) => r.name === 'endpoint')).toMatchObject({ pattern: '/feed', rev: 1, endpoint: 'handler' });
    expect(manifest2.roots).toMatchObject({ pages: { endpoint: { endpoint: { kind: 'handler', handler: 'feed', pattern: '/feed' } } } });
  });

  it('runs strict shared validation and returns no hidden draft/schema diagnostics', async () => {
    const f = await fixture();
    const created = await f.create('article', { ...page(), previewOverride: 'private-secret-preview' });
    const result = await f.executor.publish({ target: created.target, draftId: created.draftId });
    expect(result).toEqual({ ok: false, code: 'PUBLISH_VALIDATION' });
    expect(JSON.stringify(result)).not.toContain('private-secret-preview');
    expect(f.db.prepare('SELECT state FROM resource_ownership WHERE resource_id = ?').get(created.target.resourceId)!.state).toBe('live');
    expect(f.store.data.has(MANIFEST_PATH)).toBe(false);
  });

  it('publishes and deletes without content.read while the program ceiling stays narrow', async () => {
    const f = await fixture();
    const created = await f.create();
    const tokens = await new IdentitySessionManager(f.policy, f.keys, f.sessions).open({
      personId: f.person.id,
      kind: 'program',
      label: 'Publisher',
      grant: {
        id: crypto.randomUUID(),
        ceiling: [{ projectId: f.projectId, permission: 'content.publish', scopeId: 'common' }, { projectId: f.projectId, permission: 'content.delete', scopeId: 'common' }],
      },
    });
    const program = f.make(new FixedCredentialResourceAuthority(tokens.accessToken, f.verifier, f.current).authority);
    expect(await program.publish({ target: created.target, draftId: created.draftId })).toEqual({ ok: true, live: 1 });
    await expect(program.save({ target: created.target, draftId: created.draftId, document: page('/article', 2) })).rejects.toMatchObject({ status: 403 });
    expect(await program.delete({ target: created.target })).toEqual({ ok: true });
    expect(await f.manifests.readEntity(f.projectId, 'pages', 'article')).toBeNull();
    const afterDelete = f.store.json(MANIFEST_PATH) as ISiteManifest;
    expect(afterDelete.routes).toEqual([]);
    expect(afterDelete.gone).toEqual(['/article']);

    const recreated = await f.create();
    expect(recreated.target.incarnation).not.toBe(created.target.incarnation);
    expect(recreated.target.resourceId).not.toBe(created.target.resourceId);
    expect(await f.executor.delete({ target: created.target })).toEqual({ ok: false, code: 'NOT_FOUND' });
    const freshEntity = (await f.manifests.readEntity(f.projectId, 'pages', 'article'))!;
    expect(freshEntity.drafts.map((d) => d.draftId)).toEqual([recreated.draftId]);
  });

  it('moves scope and renames zero-copy without requiring read or rewriting version blobs', async () => {
    const f = await fixture();
    const created = await f.create();
    okay(await f.executor.publish({ target: created.target, draftId: created.draftId }));
    const before = (await f.manifests.readEntity(f.projectId, 'pages', 'article'))!;
    const blobKey = before.versions[0].blobKey;
    const published = f.store.data.get(blobKey)!.body;

    const scope = await f.registry.createScope(f.projectId, { title: 'Blog' });
    if (!scope.ok) throw new Error('scope fixture');
    const tokens = await new IdentitySessionManager(f.policy, f.keys, f.sessions).open({
      personId: f.person.id,
      kind: 'program',
      label: 'Mover',
      grant: {
        id: crypto.randomUUID(),
        ceiling: [{ projectId: f.projectId, permission: 'resource.move', scopeId: 'common' }, { projectId: f.projectId, permission: 'resource.move', scopeId: scope.scope.id }],
      },
    });
    const mover = f.make(new FixedCredentialResourceAuthority(tokens.accessToken, f.verifier, f.current).authority);
    f.store.calls.length = 0;
    const moved = okay(await mover.move({ target: created.target, scopeId: scope.scope.id, name: 'renamed' }));
    expect(moved.target.accessVersion).toBe(2);
    // Zero-copy rename: only manifest.json is synced, zero blob PUTs or deletes.
    expect(f.store.calls.filter((c) => c.key.startsWith('blobs/'))).toEqual([]);
    const after = (await f.manifests.readEntity(f.projectId, 'pages', 'renamed'))!;
    expect(after.versions[0].blobKey).toBe(blobKey);
    expect(f.store.data.get(blobKey)!.body).toBe(published);
    expect(after.meta).toMatchObject({ scopeId: scope.scope.id, accessVersion: 2 });
    const manifest = f.store.json(MANIFEST_PATH) as ISiteManifest;
    expect(manifest.routes).toEqual([{ pattern: '/article', name: 'renamed', rev: 1, blob: blobKey }]);
    expect(await f.manifests.readEntity(f.projectId, 'pages', 'article')).toBeNull();
    expect(await f.executor.delete({ target: created.target })).toEqual({ ok: false, code: 'CONFLICT' });
  });

  it('uses stored ownership and ignores no forged scope/project/authority fields', async () => {
    const f = await fixture();
    const created = await f.create();
    expect(await f.executor.delete({ target: created.target, scopeId: 'other' } as { target: IContentMutationTarget })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    await expect(f.executor.create({ kind: 'pages', name: 'other', scopeId: 'missing', document: page() })).rejects.toMatchObject({ status: 403 });
  });

  it('rejects duplicate entity creation cleanly without overwriting existing content or leaving locks', async () => {
    const f = await fixture();
    const first = await f.create('article');
    f.store.calls.length = 0;
    expect(await f.executor.create({ kind: 'pages', name: 'article', scopeId: 'common', document: page('/other') })).toEqual({ ok: false, code: 'ALREADY_EXISTS' });
    expect(f.store.calls.some((one) => one.method === 'put' || one.method === 'delete')).toBe(false);
    const held = (await f.manifests.readEntity(f.projectId, 'pages', 'article'))!;
    expect(held.ownership.resourceId).toBe(first.target.resourceId);
  });
});

describe('lock-free CAS concurrency, blob failures and authority revocation', () => {
  it('enforces optimistic seq CAS so only one concurrent save wins on the same seq', async () => {
    const f = await fixture();
    const created = await f.create();
    let signal!: () => void;
    const entered = new Promise<void>((resolve) => {
      signal = resolve;
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paused = false;
    f.store.beforePut = async (asked) => {
      if (!paused && asked.startsWith('blobs/')) {
        paused = true;
        signal();
        await blocked;
      }
    };
    const first = f.executor.save({ target: created.target, draftId: created.draftId, document: page('/first', 2) });
    await entered;
    const second = await f.make().save({ target: created.target, draftId: created.draftId, document: page('/second', 2) });
    expect(second).toEqual({ ok: true });
    release();
    expect(await first).toEqual({ ok: false, code: 'CONFLICT' });
    f.store.beforePut = undefined;
    expect(await f.executor.save({ target: created.target, draftId: created.draftId, document: page('/stale', 2) })).toEqual({ ok: false, code: 'CONFLICT' });
    const draft = (await f.manifests.readDraft(f.projectId, 'pages', 'article', created.draftId))!;
    expect(draft.seq).toBe(2);
    expect(f.store.json(draft.blobKey)).toMatchObject({ seq: 2, pattern: '/second' });
    expect(f.db.prepare('SELECT access_version FROM resource_ownership').get()!.access_version).toBe(1);
  });

  it('leaves zero stuck locks after a lost blob PUT reply and succeeds immediately on retry', async () => {
    const f = await fixture();
    const created = await f.create();
    f.store.afterPut = (asked) => {
      if (asked.startsWith('blobs/')) throw new Error('Lost reply after content-addressed blob PUT');
    };
    await expect(f.executor.save({ target: created.target, draftId: created.draftId, document: page('/unknown', 2) })).rejects.toMatchObject({ status: 503 });
    expect((await f.manifests.readDraft(f.projectId, 'pages', 'article', created.draftId))!.seq).toBe(1);
    expect(f.db.prepare('SELECT state FROM resource_ownership WHERE resource_id=?').get(created.target.resourceId)).toEqual({ state: 'live' });
    f.store.afterPut = undefined;
    // Retry with same doc gets 412 (idempotent!) on the blob PUT and commits cleanly in SQLite.
    expect(await f.executor.save({ target: created.target, draftId: created.draftId, document: page('/unknown', 2) })).toEqual({ ok: true });
    const draft = (await f.manifests.readDraft(f.projectId, 'pages', 'article', created.draftId))!;
    expect(draft.seq).toBe(2);
    expect(f.store.json(draft.blobKey)).toMatchObject({ seq: 2, pattern: '/unknown' });
  });

  it('rejects commit in SQLite CAS when session is revoked during blob upload, leaving orphan blob invisible', async () => {
    const f = await fixture();
    const created = await f.create();
    const beforeBlob = (await f.manifests.readDraft(f.projectId, 'pages', 'article', created.draftId))!.blobKey;
    f.store.beforePut = (key) => {
      if (key.startsWith('blobs/')) {
        f.db.prepare('UPDATE identity_sessions SET revoked_at = created_at WHERE id = ?').run(f.tokens.sessionId);
      }
      return Promise.resolve();
    };
    await expect(f.executor.save({ target: created.target, draftId: created.draftId, document: page('/revoked', 2) })).rejects.toMatchObject({ status: 403 });
    const afterDraft = (await f.manifests.readDraft(f.projectId, 'pages', 'article', created.draftId))!;
    expect(afterDraft.seq).toBe(1);
    expect(afterDraft.blobKey).toBe(beforeBlob);
  });

  it('rolls failed allocation/CAS back without an orphan ownership or entity row', async () => {
    const f = await fixture();
    const database: ISqlDatabase = {
      prepare: (word) => f.sql.prepare(word),
      batch: (statements) => {
        f.db.prepare('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = ?').run(f.projectId);
        return f.sql.batch(statements);
      },
    };
    const source = await f.catalogue.source(f.projectId);
    const executor = new RootContentExecutor({
      database,
      authority: f.root.authority,
      binding: { projectId: f.projectId, sourceKey: f.sourceKey, sourceGeneration: source.sourceGeneration, open: f.open },
      schemas: createContentSchemas(z),
      catalogue: { descriptors: () => Promise.resolve([]) },
    });
    await expect(executor.create({ kind: 'pages', name: 'article', scopeId: 'common', document: page() })).rejects.toMatchObject({ status: 403 });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_ownership').get()!.n).toBe(0);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_content_entities').get()!.n).toBe(0);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_content_drafts').get()!.n).toBe(0);
  });
});

describe('publication validation and final physical deadline boundary', () => {
  it('uses strict settings validation without leaking hidden field values', async () => {
    const f = await fixture();
    const created = await f.create('article', { ...page(), children: [{ id: 'private-child', reference, settings: { privateField: 321 }, children: [] }] });
    const source = await f.catalogue.source(f.projectId);
    const strict = new RootContentExecutor({
      database: f.sql,
      authority: f.root.authority,
      binding: { projectId: f.projectId, sourceKey: f.sourceKey, sourceGeneration: source.sourceGeneration, open: f.open },
      schemas: createContentSchemas(z),
      catalogue: { descriptors: () => Promise.resolve([{ id: reference, reference: { namespace: 'project', name: 'Page', type: 'component', version: '1.0.0' }, settings: { type: 'object', properties: { privateField: { type: 'string' } } } }]) },
    });
    const result = await strict.publish({ target: created.target, draftId: created.draftId });
    expect(result).toEqual({ ok: false, code: 'PUBLISH_VALIDATION' });
    expect(JSON.stringify(result)).not.toMatch(/privateField|321|draft|issues/);
  });

  it('preserves frozen-route protection before writing a competing published version', async () => {
    const f = await fixture();
    const workbench = await f.create('workbench', page('/workbench/{...rest}'));
    okay(await f.executor.publish({ target: workbench.target, draftId: workbench.draftId }));
    f.db.prepare('UPDATE project_content_entities SET locked = 1 WHERE project_id = ? AND name = ?').run(f.projectId, 'workbench');
    const contender = await f.create('contender', page('/workbench/pages'));
    expect(await f.executor.publish({ target: contender.target, draftId: contender.draftId })).toEqual({ ok: false, code: 'LOCKED' });
    expect((await f.manifests.readEntity(f.projectId, 'pages', 'contender'))!.liveRev).toBeNull();
  });

  it('creates and publishes a prefab using the same stored-form schemas and roots projection', async () => {
    const f = await fixture();
    const made = okay(await f.executor.create({ kind: 'prefabs', name: 'header', scopeId: 'common', document: { root: { id: 'root', reference, children: [] } } }));
    expect(await f.executor.publish({ target: made.target, draftId: made.draftId })).toEqual({ ok: true, live: 1 });
    const entity = (await f.manifests.readEntity(f.projectId, 'prefabs', 'header'))!;
    expect(entity.meta).toMatchObject({ type: 'unit', live: 1, scopeId: 'common' });
    const manifest = f.store.json(MANIFEST_PATH) as ISiteManifest;
    expect(manifest.prefabs.header).toMatchObject({ rev: 1, type: 'unit', blob: entity.versions[0].blobKey });
    const forked = okay(await f.executor.fork({ target: made.target, source: { revision: 1 } }));
    const forkedDraft = (await f.manifests.readDraft(f.projectId, 'prefabs', 'header', forked.draftId))!;
    expect(forkedDraft).toMatchObject({ baseRev: 1, seq: 1 });
    expect(f.store.json(forkedDraft.blobKey)).toMatchObject({ baseRev: 1, seq: 1 });
  });

  it('checks the deadline after actual asynchronous S3 signing and prevents the final fetch', async () => {
    const f = await fixture();
    const source = await f.catalogue.source(f.projectId);
    let expired = false;
    let fetches = 0;
    const binding = contentStoreBinding(source, () => [{ name: 'private-content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://storage.invalid/', bucket: 'content', prefix: 'project/', credentials: { accessKeyId: 'synthetic-key', secretAccessKey: 'synthetic-secret' } } }], () => {
      fetches++;
      return Promise.resolve(new Response('{}'));
    });
    const pending = binding.open((_request, _init, send) => {
      if (expired) throw new IdentityError('FORBIDDEN');
      return send();
    }).put('blobs/test.json', '{}');
    expired = true;
    await expect(pending).rejects.toMatchObject({ status: 403 });
    expect(fetches).toBe(0);
    expect(JSON.stringify(binding)).not.toMatch(/synthetic|secret|credentials/);
  });

  it.each(['idempotent-412', 'revoked'] as const)('handles real HTTP S3 blob PUT with %s outcome cleanly', async (outcome) => {
    const f = await fixture();
    const source = await f.catalogue.source(f.projectId);
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url!}`);
      if (outcome === 'revoked') {
        f.db.prepare('UPDATE identity_sessions SET revoked_at = created_at WHERE id = ?').run(f.tokens.sessionId);
      }
      response.statusCode = outcome === 'idempotent-412' ? 412 : 204;
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const binding = contentStoreBinding(source, () => [{ name: 'private-content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'content', credentials: { accessKeyId: 'synthetic-key', secretAccessKey: 'synthetic-secret' } } }]);
      const executor = new RootContentExecutor({ database: f.sql, authority: f.root.authority, binding, schemas: createContentSchemas(z), catalogue: { descriptors: () => Promise.resolve([]) } });
      const operation = executor.create({ kind: 'pages', name: 'article', scopeId: 'common', document: page() });
      if (outcome === 'revoked') {
        await expect(operation).rejects.toMatchObject({ status: 403 });
        expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_ownership').get()!.n).toBe(0);
      } else {
        expect(await operation).toMatchObject({ ok: true });
        expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_content_entities').get()!.n).toBe(1);
      }
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatch(/^PUT \/content\/blobs\/[a-f0-9]{64}\.json$/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe('media publication planning refusals', () => {
  it('publishes only the draft sequence approved in the dialog and rejects malformed approvals', async () => {
    const f = await fixture();
    const { target, draftId } = await f.create();
    const approval = { target, draftId, expectedDraftSeq: 1 };
    okay(await f.executor.save({ target, draftId, document: page('/changed', 2) }));
    f.store.calls.length = 0;
    for (const expectedDraftSeq of [0, -1, 1.5, '2', null]) {
      const malformed = { ...approval, expectedDraftSeq };
      expect(await f.executor.publish(malformed)).toEqual({ ok: false, code: 'INVALID_INPUT' });
    }
    const controller = new RootContentController(f.projectId, () => Promise.resolve(f.executor));
    const client = new HostContentMutations({
      origin: 'https://site.test', code: null,
      fetch(path, init) {
        const request = new Request(new URL(path, this.origin), init);
        request.headers.set('authorization', 'Bearer test.content.pass');
        return controller.handle(request);
      },
    });
    await expect(client.publish(approval)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.store.calls).toEqual([]);
    const refreshed = { ...approval, expectedDraftSeq: 2 };
    expect(await client.publish(refreshed)).toEqual({ ok: true, live: 1 });
  });

  it.each(['FORBIDDEN', 'INVALID_REQUEST'] as const)('refuses a definite %s media validation before writes and permits a later valid publish', async (code) => {
    const f = await fixture();
    const made = await f.create();
    const source = await f.catalogue.source(f.projectId);
    let refuse = true;
    const guarded = f.make(f.root.authority, source.sourceGeneration, () => {
      if (refuse) throw new IdentityError(code);
      return Promise.resolve();
    });
    f.store.calls.length = 0;
    expect(await guarded.publish({ target: made.target, draftId: made.draftId })).toEqual({ ok: false, code: 'PUBLISH_VALIDATION' });
    expect(f.store.calls.filter((one) => one.method === 'put' || one.method === 'delete')).toEqual([]);
    expect(f.db.prepare('SELECT state FROM resource_ownership WHERE resource_id=?').get(made.target.resourceId)!.state).toBe('live');
    refuse = false;
    expect(await guarded.publish({ target: made.target, draftId: made.draftId })).toEqual({ ok: true, live: 1 });
  });
});

describe('zero-list and anti-N+1 R2 access', () => {
  it('makes zero R2 LIST calls on create and publish and touches only blobs + manifest.json', async () => {
    const f = await fixture();
    const created = await f.create('article');
    expect(f.store.calls.filter((call) => call.method === 'list')).toEqual([]);
    expect(f.store.calls.filter((call) => call.method === 'get')).toEqual([]);
    expect(f.store.calls.filter((call) => call.method === 'put')).toHaveLength(1);
    expect(f.store.calls[0].key).toMatch(/^blobs\/[a-f0-9]{64}\.json$/);

    f.store.calls.length = 0;
    const fetchesBeforePublish = f.fetches();
    expect(await f.executor.publish({ target: created.target, draftId: created.draftId })).toEqual({ ok: true, live: 1 });
    expect(f.store.calls.filter((call) => call.method === 'list')).toEqual([]);
    expect(f.store.calls.filter((call) => call.method === 'put').map((c) => c.key)).toEqual([
      expect.stringMatching(/^blobs\/[a-f0-9]{64}\.json$/),
      MANIFEST_PATH,
    ]);
    expect(f.fetches() - fetchesBeforePublish).toBe(1);
  });
});

describe('managed content commands', () => {
  it('creates an independent editable copy and detaches only palette-managed content', async () => {
    const f = await fixture();
    const created = await f.create();
    expect(await f.executor.publish({ target: created.target, draftId: created.draftId })).toEqual({ ok: true, live: 1 });
    f.db.prepare('UPDATE project_content_entities SET locked = 1, palette_origin_json = ? WHERE project_id = ? AND resource_id = ?')
      .run(JSON.stringify({ palette: '@acme/blog', version: '1.0.0', entry: 'article' }), f.projectId, created.target.resourceId);

    expect(await f.executor.fork({ target: created.target, source: {} })).toEqual({ ok: false, code: 'LOCKED' });
    expect(await f.executor.managed('managedCopy', { target: created.target, name: 'articleCopy', pattern: '/article/' }))
      .toEqual({ ok: false, code: 'CONFLICT' });
    const copied = okay(await f.executor.managed('managedCopy', { target: created.target, name: 'articleCopy', pattern: '/copy' }));
    const copy = await f.manifests.readEntity(f.projectId, 'pages', 'articleCopy');
    expect(copy).toMatchObject({ locked: false, liveRev: null, drafts: [{ draftId: copied.draftId, pattern: '/copy' }] });
    expect(copy?.paletteOrigin).toBeUndefined();
    expect(await f.manifests.readEntity(f.projectId, 'pages', 'article')).toMatchObject({ locked: true, liveRev: 1, paletteOrigin: { version: '1.0.0' } });

    expect(await f.executor.managed('managedDetach', { target: created.target })).toEqual({ ok: true });
    const detached = await f.manifests.readEntity(f.projectId, 'pages', 'article');
    expect(detached).toMatchObject({ locked: false, liveRev: 1 });
    expect(detached?.paletteOrigin).toBeUndefined();
    expect(await f.executor.fork({ target: created.target, source: {} })).toMatchObject({ ok: true });
    expect(await f.executor.managed('managedDetach', { target: created.target })).toEqual({ ok: false, code: 'CONFLICT' });
  });
});

describe('PM-0142 frozen and cross-scope route hijacking defenses', () => {
  it('blocks double slashes, percent-encoding, trailing slashes, optional query captures, and invalid route syntax across scopes', async () => {
    const f = await fixture();
    const adminScope = await f.registry.createScope(f.projectId, { title: 'Admin' });
    const blogScope = await f.registry.createScope(f.projectId, { title: 'Blog' });
    if (!adminScope.ok || !blogScope.ok) throw new Error('scope fixture');

    // Owner publishes locked /workbench/{...rest}, locked /account, and /pricing in Admin scope
    const wb = await f.create('workbench', page('/workbench/{...rest}'));
    okay(await f.executor.publish({ target: wb.target, draftId: wb.draftId }));
    f.db.prepare('UPDATE project_content_entities SET locked = 1 WHERE project_id = ? AND name = ?').run(f.projectId, 'workbench');

    const acct = await f.create('account', page('/account'));
    okay(await f.executor.publish({ target: acct.target, draftId: acct.draftId }));
    f.db.prepare('UPDATE project_content_entities SET locked = 1 WHERE project_id = ? AND name = ?').run(f.projectId, 'account');

    const pricing = okay(await f.executor.create({ kind: 'pages', name: 'pricing', scopeId: adminScope.scope.id, document: page('/pricing') }));
    okay(await f.executor.publish({ target: pricing.target, draftId: pricing.draftId }));

    // Scoped token with rights ONLY on Blog scope
    const blogTokens = await new IdentitySessionManager(f.policy, f.keys, f.sessions).open({
      personId: f.person.id,
      kind: 'program',
      label: 'BlogEditor',
      grant: {
        id: crypto.randomUUID(),
        ceiling: [
          { projectId: f.projectId, permission: 'content.create', scopeId: blogScope.scope.id },
          { projectId: f.projectId, permission: 'content.edit', scopeId: blogScope.scope.id },
          { projectId: f.projectId, permission: 'content.publish', scopeId: blogScope.scope.id },
        ],
      },
    });
    const blogExec = f.make(new FixedCredentialResourceAuthority(blogTokens.accessToken, f.verifier, f.current).authority);

    // 1) Non-canonical & malformed patterns rejected at create before any blob PUT
    f.store.calls.length = 0;
    for (const [idx, badPattern] of [
      '//workbench/pages',
      '/%77orkbench/settings',
      '/%2fworkbench/pages',
      '/account/',
      '//pricing',
      '/%70ricing',
      '/{a}/{a}',
      '/{...a}/{...b}',
      '/' + 'x'.repeat(513),
    ].entries()) {
      expect(
        await blogExec.create({ kind: 'pages', name: `bad${idx}`, scopeId: blogScope.scope.id, document: page(badPattern) }),
        badPattern,
      ).toEqual({ ok: false, code: 'INVALID_INPUT' });
    }
    expect(f.store.calls.filter((c) => c.method === 'put')).toEqual([]);

    // 2) Optional query-capture hijack (/pricing?x={x}) and locked /workbench/pages blocked at publish
    const hijackPricing = okay(await blogExec.create({ kind: 'pages', name: 'hijackPricing', scopeId: blogScope.scope.id, document: page('/pricing?x={x}') }));
    expect(await blogExec.publish({ target: hijackPricing.target, draftId: hijackPricing.draftId })).toEqual({ ok: false, code: 'PUBLISH_VALIDATION' });

    const hijackWb = okay(await blogExec.create({ kind: 'pages', name: 'hijackWb', scopeId: blogScope.scope.id, document: page('/workbench/pages') }));
    expect(await blogExec.publish({ target: hijackWb.target, draftId: hijackWb.draftId })).toEqual({ ok: false, code: 'LOCKED' });

    // 3) Defense-in-depth on legacy pre-existing drafts bypassing create schema
    const seedLegacyDraft = async (name: string, rawPattern: string) => {
      const made = okay(await blogExec.create({ kind: 'pages', name, scopeId: blogScope.scope.id, document: page('/safe-' + name) }));
      const rawDoc = { ...page(rawPattern), seq: 1 };
      const body = JSON.stringify(rawDoc);
      const legacyKey = `blobs/${'e'.repeat(62)}${name.length.toString(16).padStart(2, '0')}.json`;
      await f.store.put(legacyKey, body);
      f.db.prepare('UPDATE project_content_drafts SET blob_key = ?, pattern = ? WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
        .run(legacyKey, rawPattern, f.projectId, made.target.resourceId, made.draftId);
      return made;
    };
    for (const [name, rawPattern, expectedCode] of [
      ['legWbSlash', '//workbench/pages', 'LOCKED'],
      ['legWbPct', '/%77orkbench/settings', 'LOCKED'],
      ['legAcctTrail', '/account/', 'LOCKED'],
      ['legDupCap', '/{a}/{a}', 'PUBLISH_VALIDATION'],
    ] as const) {
      const legacy = await seedLegacyDraft(name, rawPattern);
      expect(await blogExec.publish({ target: legacy.target, draftId: legacy.draftId }), rawPattern).toEqual({ ok: false, code: expectedCode });
    }

    // 4) Direct SqlContentManifest.publish() enforces canonical pattern, locked subtree, and optional query-capture collisions
    const directBlob = `blobs/${'a'.repeat(64)}.json`;
    const directSha = 'a'.repeat(64);
    const directCheck = await (async () => {
      const ent = (await f.manifests.readEntity(f.projectId, 'pages', 'hijackPricing'))!;
      const challenge = {
        ownership: ent.ownership,
        intent: {
          operationId: crypto.randomUUID(), projectId: f.projectId, resourceId: ent.ownership.resourceId,
          incarnation: ent.ownership.incarnation, accessVersion: ent.ownership.accessVersion,
          operation: 'publish' as const, payloadDigest: directSha, recovery: { payload: '{}' },
        },
      };
      return { ent, check: f.root.authority.consume(await f.root.authority.prepare(challenge), challenge) };
    })();
    await expect(f.manifests.publish(directCheck.check, {
      projectId: f.projectId, resourceId: directCheck.ent.ownership.resourceId,
      incarnation: directCheck.ent.ownership.incarnation, accessVersion: directCheck.ent.ownership.accessVersion,
      blobKey: directBlob, blobSha256: directSha, pattern: '//workbench/pages',
      rootsEntry: { refs: [] }, generation: 'g-bad',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await f.manifests.publish(directCheck.check, {
      projectId: f.projectId, resourceId: directCheck.ent.ownership.resourceId,
      incarnation: directCheck.ent.ownership.incarnation, accessVersion: directCheck.ent.ownership.accessVersion,
      blobKey: directBlob, blobSha256: directSha, pattern: '/workbench/pages',
      rootsEntry: { refs: [] }, generation: 'g-locked',
    })).toEqual({ ok: false, code: 'LOCKED' });
    expect(await f.manifests.publish(directCheck.check, {
      projectId: f.projectId, resourceId: directCheck.ent.ownership.resourceId,
      incarnation: directCheck.ent.ownership.incarnation, accessVersion: directCheck.ent.ownership.accessVersion,
      blobKey: directBlob, blobSha256: directSha, pattern: '/pricing?x={x}',
      rootsEntry: { refs: [] }, generation: 'g-conflict',
    })).toEqual({ ok: false, code: 'CONFLICT' });

    // 5) PatternRouter resolves every protected and cross-scope route to its rightful owner
    const manifest = f.store.json(MANIFEST_PATH) as ISiteManifest;
    const router = new PatternRouter();
    expect(router.resolve(manifest.routes, new URL('https://site.test/workbench/pages'))?.route.name).toBe('workbench');
    expect(router.resolve(manifest.routes, new URL('https://site.test/workbench/settings'))?.route.name).toBe('workbench');
    expect(router.resolve(manifest.routes, new URL('https://site.test/account'))?.route.name).toBe('account');
    expect(router.resolve(manifest.routes, new URL('https://site.test/pricing'))?.route.name).toBe('pricing');
  });
});

describe('PM-0147 dynamic transitive prefab privacy in site manifest', () => {
  it('immediately marks already-published SSR pages and outer prefabs private when a nested prefab becomes private', async () => {
    const f = await fixture();
    const publicTile = '@acme/ui@1.0.0/text/component';
    const privateTile = '@acme/auth@1.0.0/user/component';
    const projectNamespace = (f.db.prepare('SELECT namespace FROM projects WHERE id = ?').get(f.projectId) as { namespace: string }).namespace;
    f.db.prepare('INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) VALUES (?, 0, \'\', ?, 0, 0) ON CONFLICT(project_id) DO UPDATE SET config_json = excluded.config_json')
      .run(f.projectId, JSON.stringify({ namespace: projectNamespace }));
    const source = await f.catalogue.source(f.projectId);
    const executor = new RootContentExecutor({
      database: f.sql,
      authority: f.root.authority,
      binding: { projectId: f.projectId, sourceKey: f.sourceKey, sourceGeneration: source.sourceGeneration, open: f.open },
      schemas: createContentSchemas(z),
      catalogue: {
        descriptors: () => Promise.resolve([
          { id: reference, reference: { namespace: 'project', name: 'Page', type: 'component', version: '1.0.0' } },
          { id: publicTile, reference: { namespace: '@acme/ui', name: 'text', type: 'component', version: '1.0.0' } },
          { id: privateTile, private: true, reference: { namespace: '@acme/auth', name: 'user', type: 'component', version: '1.0.0' } },
        ]),
      },
    });

    // 1) Publish public inner prefab, outer prefab embedding inner, and SSR page about embedding outer
    const inner = okay(await executor.create({
      kind: 'prefabs', name: 'innerNav', scopeId: 'common',
      document: { root: { id: 'r', reference, children: [{ id: 't1', reference: publicTile, children: [] }] } },
    }));
    okay(await executor.publish({ target: inner.target, draftId: inner.draftId }));

    const outer = okay(await executor.create({
      kind: 'prefabs', name: 'pagePreset', scopeId: 'common',
      document: { root: { id: 'r', reference, children: [{ id: 'p1', reference: `${projectNamespace}@live/innerNav/prefab`, children: [] }] } },
    }));
    okay(await executor.publish({ target: outer.target, draftId: outer.draftId }));

    const about = okay(await executor.create({
      kind: 'pages', name: 'about', scopeId: 'common',
      document: {
        ...page('/about'), ssr: true,
        children: [{ id: 's1', reference: `${projectNamespace}@live/pagePreset/prefab`, children: [] }],
      },
    }));
    okay(await executor.publish({ target: about.target, draftId: about.draftId }));

    const beforeManifest = f.store.json(MANIFEST_PATH) as ISiteManifest;
    expect(beforeManifest.routes.find((r) => r.name === 'about')?.private).toBeUndefined();
    expect(beforeManifest.roots.pages.about?.private).toBeUndefined();

    // 2) Update ONLY innerNav to include a private: true tile and republish innerNav (without republishing pagePreset or about)
    const forked = okay(await executor.fork({ target: inner.target, source: { revision: 1 } }));
    okay(await executor.save({
      target: inner.target, draftId: forked.draftId,
      document: { seq: 2, root: { id: 'r', reference, children: [{ id: 'u1', reference: privateTile, children: [] }] } },
    }));
    okay(await executor.publish({ target: inner.target, draftId: forked.draftId }));

    const afterManifest = f.store.json(MANIFEST_PATH) as ISiteManifest;
    expect(afterManifest.roots.prefabs.innerNav?.private).toBe(true);
    expect(afterManifest.roots.prefabs.pagePreset?.private).toBe(true);
    expect(afterManifest.roots.pages.about?.private).toBe(true);
    expect(afterManifest.routes.find((r) => r.name === 'about')?.private).toBe(true);
  });
});
