import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { bindArtifacts } from '../../build/src/releaseArtifacts.mjs';
import { FsMediaStore } from '../../fs-media/src/fsMedia';
import { ConnectorHandle } from '../../stores/src/stores';
import { GcMetadataReader, REGISTRY_MIGRATIONS } from '../../tenancy/src/tenancy';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';
import {
  DEFAULT_GC_GRACE_WINDOW_MS,
  DEFAULT_GC_KEEP_REVISIONS,
  planProjectGc,
  runOperatorGc,
} from '../../host-platform/src/host-platform';
import type { IGcProjectSnapshot } from '../../host-platform/src/host-platform';
import { objectStoreFetch } from '../../host-platform/src/platform';
import type { IObjectStore, IObjectStoreObject } from '../../host-platform/src/platform';
import type { IStoreConnector } from '../../stores/src/stores';
import {
  formatOperatorGcLines,
  parseOperatorArgs,
  runOperatorGcCommand,
} from '../../cli/src/operatorGc.mjs';

function openMemorySqlDb(onQuery?: () => void): ISqlDatabase {
  const raw = new DatabaseSync(':memory:');
  for (const m of REGISTRY_MIGRATIONS) {
    raw.exec(m.sql);
  }
  const makeStmt = (sql: string, params: readonly unknown[] = []): ISqlStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    first<T>() {
      onQuery?.();
      const row = raw.prepare(sql).get(...(params as SQLInputValue[]));
      return Promise.resolve((row ?? null) as T | null);
    },
    all<T>() {
      onQuery?.();
      const rows = raw.prepare(sql).all(...(params as SQLInputValue[]));
      return Promise.resolve({ results: rows as T[] });
    },
    run() {
      onQuery?.();
      const info = raw.prepare(sql).run(...(params as SQLInputValue[]));
      return Promise.resolve({ meta: { changes: Number(info.changes ?? 0) } });
    },
  });
  return {
    prepare: (sql) => makeStmt(sql),
    async batch(statements) {
      const results: { meta: { changes?: number } }[] = [];
      for (const s of statements) results.push(await s.run());
      return results;
    },
  };
}

class MemoryObjectStore implements IObjectStore {
  readonly files = new Map<string, { bytes: Uint8Array; etag: string; uploaded: Date }>();

  seed(key: string, body: string, uploaded: Date): void {
    const bytes = new TextEncoder().encode(body);
    this.files.set(key, { bytes, etag: `etag-${key}-${bytes.length}`, uploaded });
  }

  head(key: string): Promise<IObjectStoreObject | null> {
    const f = this.files.get(key);
    return Promise.resolve(f ? { key, size: f.bytes.length, etag: f.etag } : null);
  }

  get(key: string): Promise<IObjectStoreObject | null> {
    const f = this.files.get(key);
    if (!f) return Promise.resolve(null);
    const copy = new Uint8Array(f.bytes);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(copy);
        controller.close();
      },
    });
    return Promise.resolve({ key, size: f.bytes.length, etag: f.etag, body });
  }

  list(options?: { readonly prefix?: string }): Promise<{ readonly objects: readonly { readonly key: string; readonly size: number; readonly etag: string; readonly uploaded: Date }[]; readonly truncated: false }> {
    const prefix = options?.prefix ?? '';
    const objects = [...this.files.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({ key, size: v.bytes.length, etag: v.etag, uploaded: v.uploaded }));
    return Promise.resolve({ objects, truncated: false });
  }

  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { readonly onlyIf?: { readonly etagMatches?: string } }): Promise<IObjectStoreObject | null> {
    const existing = this.files.get(key);
    if (options?.onlyIf?.etagMatches && existing?.etag !== options.onlyIf.etagMatches) return Promise.resolve(null);
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
    const etag = `etag-${key}-${bytes.length}-${Date.now()}`;
    this.files.set(key, { bytes, etag, uploaded: new Date() });
    return Promise.resolve({ key, size: bytes.length, etag });
  }

  delete(key: string): Promise<void> {
    this.files.delete(key);
    return Promise.resolve();
  }
}

describe('PM-0035 idempotent mark-and-sweep GC', () => {
  const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
  const OLD = NOW - 48 * 60 * 60 * 1000;
  const FRESH = NOW - 2 * 60 * 60 * 1000;

  it('sweeps only media deleted strictly over 24 hours ago and retries a partial storage failure', async () => {
    const database = openMemorySqlDb();
    const prefix = 'projects/p1/';
    const endpoint = 'https://storage.invalid/';
    const privateBytes = new MemoryObjectStore();
    const publicBytes = new MemoryObjectStore();
    const contentFetch = objectStoreFetch(privateBytes, { endpoint, bucket: 'content' },
      objectStoreFetch(publicBytes, { endpoint, bucket: 'media' }));
    const providers = (): IStoreConnector[] => (['content', 'media'] as const).map((store) => ({
      name: store, store, intent: 'read-write', connector: { transport: 's3', endpoint, bucket: store, prefix },
    }));
    const options = { database, providers, contentFetch, nowMs: NOW, graceWindowMs: 0 };
    await database.prepare(`INSERT INTO projects(id,subdomain,status,mode,storage_prefix,created_at,namespace,ready)
      VALUES ('p1','demo','active','shared',?,'2026-01-01','demo',1)`).bind(prefix).run();
    const cutoff = NOW - 24 * 3600_000;
    for (const [id, deletedAt] of [['old', cutoff - 1], ['fresh', cutoff]] as const) {
      const key = `media/${id}/photo.jpg`;
      const saved = `saved/p1/${id}/v1/hash`;
      privateBytes.seed(prefix + '__mosetta_media__/' + saved, 'file', new Date(OLD));
      publicBytes.seed(prefix + key, 'file', new Date(OLD));
      await database.prepare('INSERT INTO resource_ownership VALUES (\'p1\',?,\'media\',?,?,NULL,2,\'tombstone\')')
        .bind(id, key, id).run();
      await database.prepare('INSERT INTO media_saved_resources VALUES (\'p1\',?,?,?,\'s\',1,?,\'v\',\'hash\',4,\'image/jpeg\',NULL,?)')
        .bind(id, id, id, saved, key).run();
      await database.prepare('INSERT INTO media_resource_publications VALUES (\'p1\',?,?,?,\'\',\'url\',\'v\',\'d\',\'published\')')
        .bind(id, id, id).run();
      await database.prepare('INSERT INTO media_library(project_id,resource_id,deleted_at) VALUES (\'p1\',?,?)')
        .bind(id, deletedAt).run();
    }
    const dry = await runOperatorGc(options);
    expect(dry.summary.totalDeleteObjects).toBe(2);
    expect(privateBytes.files.size).toBe(2);
    const broken: typeof fetch = (input, init) => {
      const req = new Request(input, init);
      return req.method === 'DELETE' && req.url.includes('/media/projects/')
        ? Promise.resolve(new Response(null, { status: 503 })) : contentFetch(input, init);
    };
    await expect(runOperatorGc({ ...options, apply: true, contentFetch: broken })).rejects.toThrow();
    expect(privateBytes.files.size).toBe(1);
    expect(publicBytes.files.size).toBe(2);
    const retry = await runOperatorGc({ ...options, apply: true });
    expect(retry.summary.deletedSqlRows).toBe(2);
    expect([...publicBytes.files.keys()]).toEqual([prefix + 'media/fresh/photo.jpg']);
    expect([...privateBytes.files.keys()]).toEqual([prefix + '__mosetta_media__/saved/p1/fresh/v1/hash']);
    const again = await runOperatorGc({ ...options, apply: true });
    expect(again.summary.totalDeleteObjects).toBe(0);
    expect(again.summary.deletedSqlRows).toBe(0);
  });

  it('pure planner protects live refs, system palettes, grace window, and active I/O while sweeping orphans', () => {
    const baseSnapshot: IGcProjectSnapshot = {
      projectId: 'proj-1',
      subdomain: 'acme',
      isSystemProject: false,
      hasActiveIoOperation: false,
      nowMs: NOW,
      keepRevisions: DEFAULT_GC_KEEP_REVISIONS,
      graceWindowMs: DEFAULT_GC_GRACE_WINDOW_MS,
      draftTtlMs: 30 * 24 * 60 * 60 * 1000,
      publicCodeObjects: [
        { key: 'index.json', size: 120, lastModifiedMs: OLD },
        { key: 'acme@1.0.0/hero/hero.component.js', size: 1000, lastModifiedMs: OLD },
        { key: 'acme@1.0.0/manifest.json', size: 200, lastModifiedMs: OLD },
        { key: 'acme@1.1.0/hero/hero.component.js', size: 1100, lastModifiedMs: OLD },
        { key: 'acme@1.1.0/manifest.json', size: 220, lastModifiedMs: OLD },
        { key: 'acme@0.9.0/hero/hero.component.js', size: 900, lastModifiedMs: FRESH },
        { key: '@mosetta/ui-kit-react@0.0.10/heading/heading.component.js', size: 500, lastModifiedMs: OLD },
        { key: 'deps/react@19.2.0/index.js', size: 3000, lastModifiedMs: OLD },
        { key: 'deps/orphan-lib@1.0.0/index.js', size: 4000, lastModifiedMs: OLD },
        { key: 'drafts/acme/old-draft/manifest.json', size: 300, lastModifiedMs: OLD },
        { key: 'drafts/acme/active-draft/manifest.json', size: 300, lastModifiedMs: OLD },
      ],
      privateCodeObjects: [
        { key: 'sources/blobs/' + 'a'.repeat(64), size: 500, lastModifiedMs: OLD },
        { key: 'sources/blobs/' + 'b'.repeat(64), size: 600, lastModifiedMs: OLD },
        { key: 'drafts/acme/pool-stale-gen.json', size: 150, lastModifiedMs: OLD },
        { key: 'drafts/acme/pool-live-gen.json', size: 150, lastModifiedMs: OLD },
      ],
      contentObjects: [
        { key: 'blobs/' + '1'.repeat(64) + '.json', size: 400, lastModifiedMs: OLD },
        { key: 'blobs/' + '2'.repeat(64) + '.json', size: 450, lastModifiedMs: OLD },
      ],
      mediaPrivateObjects: [
        { key: '__mosetta_media__/staging/proj-1/res-active/inc1', size: 700, lastModifiedMs: OLD },
        { key: '__mosetta_media__/staging/proj-1/res-stale/inc2', size: 800, lastModifiedMs: OLD },
        { key: '__mosetta_media__/saved/proj-1/res-saved/inc3/' + 'c'.repeat(64), size: 900, lastModifiedMs: OLD },
        { key: '__mosetta_media__/saved/proj-1/res-orphan/inc4/' + 'd'.repeat(64), size: 950, lastModifiedMs: OLD },
      ],
      publicIndexPalettes: {
        acme: { latest: '1.1.0', versions: ['0.9.0', '1.0.0', '1.1.0'] },
      },
      releaseManifests: new Map([
        ['acme@1.1.0', { pkg: 'acme', release: '1.1.0', entities: [{ id: 'acme@1.1.0/hero/component', dependencies: ['deps/react@19.2.0'] }] }],
      ]),
      referencedPaletteVersions: new Set(),
      referencedContentBlobKeys: new Set(['blobs/' + '1'.repeat(64) + '.json']),
      reachableSourceBlobShas: new Set(['a'.repeat(64)]),
      draftPool: {
        drafts: [
          { id: 'active-draft', pkg: 'acme', at: new Date(NOW - 3600_000).toISOString() },
          { id: 'old-draft', pkg: 'acme', at: new Date(NOW - 45 * 24 * 3600_000).toISOString() },
        ],
        generations: { acme: 'live-gen' },
      },
      activeMediaStagingKeys: new Set(['__mosetta_media__/staging/proj-1/res-active/inc1']),
      savedMediaKeys: new Set(['__mosetta_media__/saved/proj-1/res-saved/inc3/' + 'c'.repeat(64)]),
      expiredContentDrafts: [],
      expiredMediaTickets: [],
      expiredMediaLeases: [],
    };

    const plan = planProjectGc(baseSnapshot);
    const deleteKeys = plan.objectDeletes.map((d) => d.key);

    // Must keep latest (1.1.0), system palette (@mosetta/*), fresh grace-window release (0.9.0),
    // reachable dep (react), reachable source/content blobs, active draft & live pool generation, active/saved media
    expect(deleteKeys).not.toContain('acme@1.1.0/hero/hero.component.js');
    expect(deleteKeys).not.toContain('@mosetta/ui-kit-react@0.0.10/heading/heading.component.js');
    expect(deleteKeys).not.toContain('acme@0.9.0/hero/hero.component.js');
    expect(deleteKeys).not.toContain('deps/react@19.2.0/index.js');
    expect(deleteKeys).not.toContain('sources/blobs/' + 'a'.repeat(64));
    expect(deleteKeys).not.toContain('blobs/' + '1'.repeat(64) + '.json');
    expect(deleteKeys).not.toContain('drafts/acme/active-draft/manifest.json');
    expect(deleteKeys).not.toContain('drafts/acme/pool-live-gen.json');
    expect(deleteKeys).not.toContain('__mosetta_media__/staging/proj-1/res-active/inc1');
    expect(deleteKeys).not.toContain('__mosetta_media__/saved/proj-1/res-saved/inc3/' + 'c'.repeat(64));

    // Must sweep old unreferenced release 1.0.0, orphan dep, orphan source/content blobs, expired draft/pool, temp/orphan media
    expect(deleteKeys).toContain('acme@1.0.0/hero/hero.component.js');
    expect(deleteKeys).toContain('deps/orphan-lib@1.0.0/index.js');
    expect(deleteKeys).toContain('sources/blobs/' + 'b'.repeat(64));
    expect(deleteKeys).toContain('blobs/' + '2'.repeat(64) + '.json');
    expect(deleteKeys).toContain('drafts/acme/old-draft/manifest.json');
    expect(deleteKeys).toContain('drafts/acme/pool-stale-gen.json');
    expect(deleteKeys).toContain('__mosetta_media__/staging/proj-1/res-stale/inc2');
    expect(deleteKeys).toContain('__mosetta_media__/saved/proj-1/res-orphan/inc4/' + 'd'.repeat(64));
    expect(plan.protectedByGraceWindow).toBe(1);
    expect(plan.totalDeleteBytes).toBe(1000 + 200 + 4000 + 300 + 600 + 150 + 450 + 800 + 950);

    // Active project_io_operations must protect ALL code objects against concurrent push race
    const ioProtected = planProjectGc({ ...baseSnapshot, hasActiveIoOperation: true });
    expect(ioProtected.protectedByActiveIo).toBe(true);
    expect(ioProtected.objectDeletes.filter((d) => d.store === 'public-code' || d.store === 'private-code')).toHaveLength(0);
  });

  it('end-to-end runOperatorGc respects K=10 rollback window, dry-run zero writes, and strict idempotency on apply', async () => {
    const db = openMemorySqlDb();
    await db.prepare(
      'INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind('p1', 'demo', 'active', 'shared', 'projects/demo/', new Date(OLD).toISOString(), 'demo', 1).run();
    await db.prepare(
      'INSERT INTO project_scopes (project_id, id, title, title_key, description, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind('p1', 'common', 'Common', 'common', '', new Date(OLD).toISOString()).run();
    await db.prepare(
      'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind('p1', 'res-home', 'pages', 'home', 'inc-home', 'common', 1, 'live').run();
    await db.prepare(
      'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind('p1', 'res-home', 'pages', 'home', 12, 13, 0, 0).run();

    const pubStore = new MemoryObjectStore();
    const privStore = new MemoryObjectStore();
    const contentStore = new MemoryObjectStore();
    const mediaStore = new MemoryObjectStore();
    const oldDate = new Date(OLD);

    // Seed 12 revisions: rev 1..2 are outside K=10 rollback window (revs 3..12 kept)
    for (let rev = 1; rev <= 12; rev++) {
      const sha = String(rev).padStart(64, '0');
      const blobKey = `blobs/${sha}.json`;
      await db.prepare(
        'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind('p1', 'res-home', rev, rev === 12 ? 'published' : 'archived', blobKey, sha, OLD + rev * 1000).run();
      contentStore.seed(`projects/demo/${blobKey}`, JSON.stringify({
        tree: { id: 'root', reference: `demo@1.${rev}.0/card`, children: [] },
      }), oldDate);
    }

    // One active draft + one expired draft (45 days old)
    const activeDraftSha = 'a'.repeat(64);
    const expiredDraftSha = 'e'.repeat(64);
    await db.prepare(
      'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind('p1', 'res-home', 'draft-active', 1, 12, `blobs/${activeDraftSha}.json`, activeDraftSha, new Date(NOW).toISOString(), NOW - 3600_000).run();
    await db.prepare(
      'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind('p1', 'res-home', 'draft-expired', 1, 1, `blobs/${expiredDraftSha}.json`, expiredDraftSha, new Date(OLD).toISOString(), NOW - 45 * 24 * 3600_000).run();
    contentStore.seed(`projects/demo/blobs/${activeDraftSha}.json`, JSON.stringify({ tree: { id: 'r', reference: 'demo@1.12.0/card' } }), oldDate);
    contentStore.seed(`projects/demo/blobs/${expiredDraftSha}.json`, JSON.stringify({ tree: { id: 'r', reference: 'demo@1.1.0/card' } }), oldDate);

    // Expired media preview lease
    await db.prepare(
      'INSERT INTO media_preview_leases (id, project_id, operation_id, preview_token, assets_json, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind('lease-old', 'p1', 'op-1', 'tok-1', '[]', OLD).run();

    // Seed public code store with releases 1.1.0..1.12.0
    const versions = Array.from({ length: 12 }, (_, i) => `1.${i + 1}.0`);
    pubStore.seed('projects/demo/index.json', JSON.stringify({ version: 1, palettes: { demo: { latest: '1.12.0', versions } } }), oldDate);
    for (const v of versions) {
      pubStore.seed(`projects/demo/demo@${v}/card/card.component.js`, `/* ${v} */`, oldDate);
      pubStore.seed(`projects/demo/demo@${v}/manifest.json`, JSON.stringify({ version: 1, pkg: 'demo', release: v, entities: [] }), oldDate);
    }

    const endpoint = 'https://s3.test/';
    const providers = (project: IProjectRecord): readonly IStoreConnector[] => [
      { name: 'pub', store: 'public-code', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'pub', prefix: `projects/${project.subdomain}/` } },
      { name: 'priv', store: 'private-code', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'priv', prefix: `projects/${project.subdomain}/` } },
      { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'content', prefix: project.storage.prefix } },
      { name: 'media', store: 'media', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'media', prefix: '' } },
    ];

    const f1 = objectStoreFetch(pubStore, { endpoint, bucket: 'pub' });
    const f2 = objectStoreFetch(privStore, { endpoint, bucket: 'priv' }, f1);
    const f3 = objectStoreFetch(contentStore, { endpoint, bucket: 'content' }, f2);
    const contentFetch = objectStoreFetch(mediaStore, { endpoint, bucket: 'media' }, f3);

    const beforeFiles = pubStore.files.size + contentStore.files.size;

    // 1. Default dry-run: zero writes/deletes
    const dry = await runOperatorGc({ database: db, providers, contentFetch, nowMs: NOW });
    expect(dry.dryRun).toBe(true);
    expect(dry.applied).toBe(false);
    expect(dry.summary.deletedObjects).toBe(0);
    expect(dry.summary.deletedSqlRows).toBe(0);
    expect(dry.projects[0]?.prunedPaletteReleases).toEqual(['demo@1.1.0', 'demo@1.2.0']);
    expect(dry.summary.totalDeleteObjects).toBe(2 * 2 + 3); // 2 old releases * 2 files + 2 old rev content blobs + 1 expired draft blob
    expect(dry.summary.totalDeleteSqlRows).toBe(2); // 1 expired draft + 1 expired media preview lease
    expect(pubStore.files.size + contentStore.files.size).toBe(beforeFiles);

    // 2. Apply sweeps orphans while preserving revs 3..12 and active draft
    const applied = await runOperatorGc({ database: db, providers, contentFetch, nowMs: NOW, apply: true });
    expect(applied.dryRun).toBe(false);
    expect(applied.applied).toBe(true);
    expect(applied.summary.deletedObjects).toBe(7);
    expect(applied.summary.deletedSqlRows).toBe(2);
    expect(pubStore.files.has('projects/demo/demo@1.1.0/card/card.component.js')).toBe(false);
    expect(pubStore.files.has('projects/demo/demo@1.2.0/card/card.component.js')).toBe(false);
    expect(pubStore.files.has('projects/demo/demo@1.3.0/card/card.component.js')).toBe(true);
    expect(pubStore.files.has('projects/demo/demo@1.12.0/card/card.component.js')).toBe(true);
    expect(contentStore.files.has(`projects/demo/blobs/${activeDraftSha}.json`)).toBe(true);
    expect(contentStore.files.has(`projects/demo/blobs/${expiredDraftSha}.json`)).toBe(false);

    // Verify index.json pruned 1.1.0 & 1.2.0 while keeping 1.3.0..1.12.0
    const nextIdx = JSON.parse(new TextDecoder().decode(pubStore.files.get('projects/demo/index.json')!.bytes)) as { palettes: { demo: { versions: string[] } } };
    expect(nextIdx.palettes.demo.versions).not.toContain('1.1.0');
    expect(nextIdx.palettes.demo.versions).toContain('1.3.0');
    expect(nextIdx.palettes.demo.versions).toContain('1.12.0');

    // 3. Re-run is strictly idempotent
    const second = await runOperatorGc({ database: db, providers, contentFetch, nowMs: NOW, apply: true });
    expect(second.summary.totalDeleteObjects).toBe(0);
    expect(second.summary.totalDeleteBytes).toBe(0);
    expect(second.summary.totalDeleteSqlRows).toBe(0);
    expect(second.summary.deletedObjects).toBe(0);
  });

  it('O(1) SQL query count: GcMetadataReader runs the exact same query count on 2 vs 35 entities', async () => {
    const measure = async (entityCount: number): Promise<number> => {
      let queries = 0;
      const db = openMemorySqlDb(() => {
        queries++;
      });
      await db.prepare(
        'INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind('p1', 'scale', 'active', 'shared', 'projects/scale/', new Date(OLD).toISOString(), 'scale', 1).run();
      await db.prepare(
        'INSERT INTO project_scopes (project_id, id, title, title_key, description, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind('p1', 'common', 'Common', 'common', '', new Date(OLD).toISOString()).run();
      for (let i = 0; i < entityCount; i++) {
        await db.prepare(
          'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind('p1', `res-${i}`, 'pages', `page-${i}`, `inc-${i}`, 'common', 1, 'live').run();
        await db.prepare(
          'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind('p1', `res-${i}`, 'pages', `page-${i}`, 1, 2, 0, 0).run();
        await db.prepare(
          'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).bind('p1', `res-${i}`, 1, 'published', `blobs/${String(i).padStart(64, '0')}.json`, String(i).padStart(64, '0'), OLD).run();
      }
      queries = 0;
      const snap = await GcMetadataReader.readSnapshot(db, {
        nowMs: NOW,
        keepRevisions: 10,
        graceWindowMs: DEFAULT_GC_GRACE_WINDOW_MS,
        draftTtlMs: 30 * 24 * 3600_000,
      });
      expect(snap.projects[0]?.reachableContentBlobKeys).toHaveLength(entityCount);
      return queries;
    };

    const qSmall = await measure(2);
    const qLarge = await measure(35);
    expect(qSmall).toBe(7);
    expect(qLarge).toBe(qSmall);
  });

  it('CLI mosetta operator gc defaults to dry-run, rejects conflicting flags, and sends POST /v1/operator/gc', async () => {
    const dryParsed = parseOperatorArgs(['operator', 'gc', '--api', 'https://api.mosetta.dev']);
    expect(dryParsed.dryRun).toBe(true);
    expect(dryParsed.apply).toBe(false);

    const applyParsed = parseOperatorArgs(['operator', 'gc', '--apply', '--project', 'demo', '--keep-revisions', '5', '--grace-hours', '12', '--api', 'https://api.mosetta.dev']);
    expect(applyParsed.apply).toBe(true);
    expect(applyParsed.dryRun).toBe(false);
    expect(applyParsed.project).toBe('demo');
    expect(applyParsed.keepRevisions).toBe(5);
    expect(applyParsed.graceWindowHours).toBe(12);

    expect(() => parseOperatorArgs(['operator', 'gc', '--apply', '--dry-run'])).toThrow(/cannot combine/);

    let capturedBody: Record<string, unknown> | null = null;
    const result = await runOperatorGcCommand('/tmp', dryParsed, {
      env: { MOSETTA_OPERATOR_TOKEN: 'op-tok' },
      fetchImpl: (_url: string, init?: RequestInit) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        capturedBody = JSON.parse(rawBody) as Record<string, unknown>;
        return Promise.resolve(Response.json({
          ok: true,
          dryRun: true,
          applied: false,
          generatedAt: new Date(NOW).toISOString(),
          policy: { keepRevisions: 10, graceWindowMs: DEFAULT_GC_GRACE_WINDOW_MS, draftTtlMs: 30 * 24 * 3600_000 },
          summary: {
            projectsScanned: 2,
            protectedByActiveIo: 1,
            protectedByGraceWindow: 3,
            totalDeleteObjects: 4,
            totalDeleteBytes: 2048,
            totalDeleteSqlRows: 1,
            deletedObjects: 0,
            deletedBytes: 0,
            deletedSqlRows: 0,
            byCategory: { orphanDep: { objects: 4, bytes: 2048 } },
          },
          projects: [],
        }));
      },
    });
    expect(capturedBody).toEqual({ dryRun: true, apply: false });
    const lines = formatOperatorGcLines(result);
    expect(lines.join('\n')).toContain('DRY-RUN');
    expect(lines.join('\n')).toContain('2.0 KB');
  });

  it('skips read-only web CDN connectors without throwing StoreOpError', async () => {
    const db = openMemorySqlDb();
    await db.prepare(
      'INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind('p-web', 'platform-web', 'active', 'shared', 'projects/platform-web/', new Date(OLD).toISOString(), 'platform-web', 1).run();
    const store = new MemoryObjectStore();
    const res = await runOperatorGc({
      database: db,
      contentFetch: objectStoreFetch(store, { endpoint: 'https://s3.gc.test/', bucket: 'content' }),
      providers: () => [
        { name: 'platform-cdn', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.example.invalid/' } },
        { name: 'content-s3', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://s3.gc.test/', bucket: 'content', prefix: 'projects/platform-web/' } },
      ],
      apply: false,
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    expect(res.summary.projectsScanned).toBe(1);
    expect(res.summary.deletedObjects).toBe(0);
  });
});

describe('operator gc for interrupted palette releases', () => {
  const endpoint = 'https://storage.example/';
  const credentials = { accessKeyId: 'internal', secretAccessKey: randomUUID() };
  const prefix = 'projects/demo/';
  const day = 24 * 3600_000;
  const marker = (release: string): string => `releases/bindings/${release}/manifest.json`;

  async function setup(transport?: typeof fetch) {
    let queries = 0;
    const database = openMemorySqlDb(() => {
      queries++;
    });
    await database.prepare(
      'INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind('p1', 'demo', 'active', 'shared', prefix, new Date().toISOString(), 'demo', 1).run();
    const provider = (side: 'public' | 'private'): IStoreConnector => ({
      name: side, store: `${side}-code`, intent: 'read-write',
      connector: { transport: 's3', bucket: side, prefix, endpoint, credentials },
    });
    const native = objectStoreFetch(new MemoryObjectStore(), { endpoint, bucket: 'public' });
    const contentFetch = transport ?? objectStoreFetch(new MemoryObjectStore(), { endpoint, bucket: 'private' }, native);
    const stores = {
      public: new ConnectorHandle(provider('public'), contentFetch),
      private: new ConnectorHandle(provider('private'), contentFetch),
    };
    const options = { database, providers: () => [provider('public'), provider('private')], contentFetch };
    return { stores, options, queries: () => queries };
  }

  it('protects the entire reservation until all ages are known and strictly over 24h, even with zero grace', () => {
    const nowMs = Date.UTC(2026, 11, 16);
    const old = nowMs - day - 1;
    const claim = { key: marker('kit@1.2.3'), size: 64 };
    const file = { key: 'kit@1.2.3/title.js', size: 12, lastModifiedMs: old };
    const snapshot: IGcProjectSnapshot = {
      projectId: 'p1', subdomain: 'demo', isSystemProject: false, hasActiveIoOperation: false,
      nowMs, keepRevisions: 10, graceWindowMs: 0, draftTtlMs: 30 * day,
      publicCodeObjects: [file, { ...claim, lastModifiedMs: old }],
      privateCodeObjects: [{ ...claim, lastModifiedMs: old }],
      contentObjects: [], mediaPrivateObjects: [], publicIndexPalettes: {}, releaseManifests: new Map(),
      referencedPaletteVersions: new Set(), referencedContentBlobKeys: new Set(), reachableSourceBlobShas: new Set(),
      draftPool: null, activeMediaStagingKeys: new Set(), savedMediaKeys: new Set(),
      expiredContentDrafts: [], expiredMediaTickets: [], expiredMediaLeases: [],
    };
    for (const change of [
      { privateCodeObjects: [claim] },
      { privateCodeObjects: [{ ...claim, lastModifiedMs: nowMs - day }] },
      { privateCodeObjects: [{ ...claim, lastModifiedMs: nowMs - day / 2 }] },
      { publicCodeObjects: [{ ...file, lastModifiedMs: nowMs }, { ...claim, lastModifiedMs: old }] },
      { graceWindowMs: 2 * day },
      { hasActiveIoOperation: true },
      { canSweepBindings: false },
      { referencedPaletteVersions: new Set(['kit@1.2.3']) },
    ]) {
      const plan = planProjectGc({ ...snapshot, ...change });
      expect(plan.incompleteBindings).toBe(0);
      expect(plan.objectDeletes).toEqual([]);
    }
    const expired = planProjectGc(snapshot);
    expect(expired.incompleteBindings).toBe(1);
    expect(expired.objectDeletes.map(({ store, key }) => [store, key])).toEqual([
      ['public-code', file.key], ['public-code', claim.key], ['private-code', claim.key],
    ]);
  });

  it.each(['R2', 'FS'])('sweeps only abandoned file sets through %s, in dry-run and repeatable apply', async (backend) => {
    const root = mkdtempSync(join(tmpdir(), 'binding-gc-'));
    const fs = backend === 'FS' ? new FsMediaStore({ root, credentials }) : null;
    try {
      const { stores, options, queries } = await setup(fs ? (input, init) => fs.handle(new Request(input, init)) : undefined);
      const lost = '@site/home@1.2.3';
      const detached = 'deps/lost@1.0.0/lost@1.0.0.js';
      const shared = 'deps/shared@1.0.0/shared@1.0.0.js';
      const registered = 'deps/saved@1.0.0/saved@1.0.0.js';
      const manifest = JSON.stringify({
        version: 1, pkg: '@mosetta/kit', release: '1.0.0',
        entities: [{ id: '@mosetta/kit@1.0.0/title/component', dependencies: ['deps/shared@1.0.0'] }],
      });
      const pub = new Map([
        [`${lost}/title/title.component.js`, 'body'], [`${lost}/missing.js`, 'not uploaded'],
        ['@mosetta/kit@1.0.0/manifest.json', manifest], [shared, 'live'], [registered, 'saved'], [detached, 'orphan'],
      ]);
      const priv = new Map([[`${lost}/title/title.server.js`, 'server'], ['backend@1.0.0/a.js', 'private']]);
      await bindArtifacts(stores, { public: pub, private: priv }, 2);
      pub.delete(`${lost}/missing.js`);
      for (const [k, v] of pub) expect((await stores.public.put(k, v)).ok).toBe(true);
      for (const [k, v] of priv) expect((await stores.private.put(k, v)).ok).toBe(true);
      const entry = { latest: '1.0.0', versions: ['1.0.0'] };
      await stores.public.put('index.json', JSON.stringify({ version: 1, palettes: { '@mosetta/kit': entry } }));
      await stores.private.put('index.json', JSON.stringify({ version: 1, palettes: { backend: entry } }));
      await stores.public.put('deps/index.json', JSON.stringify({ version: 1, entries: { 'deps/saved@1.0.0': { id: 'deps/saved@1.0.0' } } }));
      await stores.private.put('releases/bindings/contract/v1.json', '{}');

      const before = await Promise.all([stores.public.list(''), stores.private.list('')]);
      const nowMs = Date.now() + 2 * day;
      const start = queries();
      const dry = await runOperatorGc({ ...options, nowMs });
      expect(queries() - start).toBe(7);
      expect(dry.summary.incompleteBindings).toBe(2);
      expect(formatOperatorGcLines(dry)).toContain('  Incomplete bindings: 2');
      expect(dry.summary.byCategory.incompleteBinding.objects).toBe(4);
      expect(dry.summary.byCategory.paletteRelease.objects).toBe(2);
      expect(dry.summary.byCategory.orphanDep.objects).toBe(1);
      expect(dry.summary.totalDeleteObjects).toBe(7);
      expect(dry.summary.deletedObjects).toBe(0);
      expect(await Promise.all([stores.public.list(''), stores.private.list('')])).toEqual(before);

      const applied = await runOperatorGc({ ...options, nowMs, apply: true });
      expect(applied.summary.deletedObjects).toBe(7);
      for (const store of [stores.public, stores.private]) {
        const keys = (await store.list('')).map((item) => item.key);
        expect(keys).not.toContain(marker(lost));
        expect(keys.some((key) => key.startsWith(`${lost}/`) || key.includes('lost@1.0.0'))).toBe(false);
        expect(keys).toContain(marker('@mosetta/kit@1.0.0'));
      }
      expect(await (await stores.public.get(shared)).text()).toBe('live');
      expect(await (await stores.public.get(registered)).text()).toBe('saved');
      expect(await (await stores.private.get('backend@1.0.0/a.js')).text()).toBe('private');
      expect(await (await stores.private.get(marker('backend@1.0.0'))).text()).toContain('backend@1.0.0/a.js');
      expect(await (await stores.private.get('releases/bindings/contract/v1.json')).text()).toBe('{}');
      const again = await runOperatorGc({ ...options, nowMs, apply: true });
      expect(again.summary.incompleteBindings).toBe(0);
      expect(formatOperatorGcLines(again)).toContain('  Incomplete bindings: 0');
      expect(again.summary.deletedObjects).toBe(0);
    } finally {
      fs?.close();
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('keeps a pruned release immutable when the next sweep finds it missing from both indexes', async () => {
    const { stores, options } = await setup();
    const key = 'kit@1.0.0/title.component.js';
    await bindArtifacts(stores, { public: new Map([[key, 'v1']]), private: new Map() }, 1);
    await stores.public.put(key, 'v1');
    const palettes = { kit: { latest: '2.0.0', versions: ['1.0.0', '2.0.0'] } };
    for (const store of [stores.public, stores.private]) {
      await store.put('index.json', JSON.stringify({ version: 1, palettes }));
    }
    const nowMs = Date.now() + 2 * day;
    const retired = 'releases/retired/kit@1.0.0/manifest.json';
    const dry = await runOperatorGc({ ...options, nowMs });
    expect(dry.summary.incompleteBindings).toBe(0);
    expect((await stores.private.get(retired)).status).toBe(404);

    const first = await runOperatorGc({ ...options, nowMs, apply: true });
    expect(first.projects[0]?.prunedPaletteReleases).toEqual(['kit@1.0.0']);
    expect((await stores.public.get(key)).status).toBe(404);
    expect((await stores.private.get(retired)).status).toBe(200);
    for (const store of [stores.public, stores.private]) {
      expect(await (await store.get('index.json')).json()).toMatchObject({ palettes: { kit: { versions: ['2.0.0'] } } });
    }
    const second = await runOperatorGc({ ...options, nowMs: nowMs + 2 * day, apply: true });
    expect(second.summary.incompleteBindings).toBe(0);
    expect(second.summary.deletedObjects).toBe(0);
    await expect(bindArtifacts(stores, { public: new Map([[key, 'v2']]), private: new Map() }, 1))
      .rejects.toThrow(/other bytes/);
  });

  it('discards only expired pre-index upload leases after a worker crash', async () => {
    const { stores, options } = await setup();
    await bindArtifacts(stores, { public: new Map(), private: new Map([['kit@1.2.3/private.js', 'test']]) }, 1);
    const now = Date.now();
    const db = options.database;
    await db.prepare(`INSERT INTO project_io_operations
      (operation_id, nonce, capability_hash, project_id, target_name, permission, source_key, source_generation,
       provider_generation, payload_digest, credential_key, original_proof, credential_end_ms, state, created_at_ms)
      VALUES ('upload', 'nonce', 'hash', 'p1', 'palettes/kit', 'code.release', 'src', 1, 'g', 'd', 'c', '{}', ?, 'active', ?)`)
      .bind(now + 3 * day, now).run();
    const dry = (days = 4) => runOperatorGc({ ...options, nowMs: now + days * day });
    expect((await dry(2)).summary.protectedByActiveIo).toBe(1);
    expect((await dry()).summary.incompleteBindings).toBe(1);
    await db.prepare('UPDATE project_io_operations SET state = \'uncertain\'').run();
    expect((await dry()).summary.protectedByActiveIo).toBe(1);
  });

  it('handles private reservations before the first upload with constant SQL cost', async () => {
    const { stores, options, queries } = await setup();
    const nowMs = Date.now() + 2 * day;
    for (const count of [1, 35]) {
      const files = Array.from({ length: count }, (_, i) => [`kit@1.0.${i}/private.js`, 'private'] as const);
      await bindArtifacts(stores, { public: new Map(), private: new Map(files) }, 2);
      const start = queries();
      const dry = await runOperatorGc({ ...options, nowMs });
      expect(queries() - start).toBe(7);
      expect(dry.summary.incompleteBindings).toBe(count);
      expect(dry.summary.totalDeleteObjects).toBe(count);
    }
    const applied = await runOperatorGc({ ...options, nowMs, apply: true });
    expect(applied.summary.deletedObjects).toBe(35);
    expect(await stores.private.list('')).toEqual([]);
  });

  it('can clean up a system release interrupted between private and public claims', async () => {
    const { stores, options } = await setup();
    const partial = new ConnectorHandle(stores.public.provider, (input, init) => init?.method === 'PUT'
      ? Promise.resolve(new Response(null, { status: 503 }))
      : options.contentFetch(input, init));
    const key = '@mosetta/landing@1.0.0/home.component.js';
    await expect(bindArtifacts({ ...stores, public: partial }, {
      public: new Map([[key, 'bound']]), private: new Map(),
    }, 1)).rejects.toThrow(/503/);
    const nowMs = Date.now() + 2 * day;
    const applied = await runOperatorGc({ ...options, nowMs, apply: true });
    expect(applied.summary.incompleteBindings).toBe(1);
    expect(applied.summary.deletedObjects).toBe(1);
    expect(await stores.private.list('')).toEqual([]);
  });

  it.each([
    ['GET', 'public', 'index.json', 503],
    ['GET', 'private', 'index.json', 503],
    ['GET', 'public', 'deps/index.json', 503],
    ['GET', 'public', 'index.json', 200],
    ['DELETE', 'public', 'kit@1.0.0/a.js', 503],
  ] as const)('keeps reservations if %s %s/%s returns an invalid response (%d)', async (method, bucket, path, status) => {
    const { stores, options } = await setup();
    const key = 'kit@1.0.0/a.js';
    await bindArtifacts(stores, { public: new Map([[key, 'bound']]), private: new Map() }, 1);
    await stores.public.put(key, 'bound');
    const contentFetch: typeof fetch = (input, init) => {
      const req = new Request(input, init);
      if (req.method === method && decodeURIComponent(req.url) === endpoint + bucket + '/' + prefix + path) {
        return Promise.resolve(new Response('{}', { status }));
      }
      return options.contentFetch(input, init);
    };
    const nowMs = Date.now() + 2 * day;
    await expect(runOperatorGc({ ...options, contentFetch, nowMs, apply: true })).rejects.toThrow();
    for (const store of [stores.public, stores.private]) {
      expect((await store.get(marker('kit@1.0.0'))).status).toBe(200);
    }
    expect(await (await stores.public.get(key)).text()).toBe('bound');
    const retried = await runOperatorGc({ ...options, nowMs, apply: true });
    expect(retried.summary.deletedObjects).toBe(3);
  });
});
