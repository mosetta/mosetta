import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  AccessPassVerifier,
  IdentitySessionManager,
} from '@mosetta/identity';
import {
  MEDIA_BINDING_COLUMNS,
  SqlIdentitySessions,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  mediaBindingValues,
  mediaStorageFingerprint,
} from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { describe, expect, it } from 'vitest';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { PortableMediaRuntime } from '../src/media';
import type { IMediaStorageBackend, IMediaStorageBinding } from '../src/media';
import { MediaLibrary } from '../src/mediaLibrary';
import { MediaResourceGate } from '../src/mediaResourceGate';

const __dir = dirname(fileURLToPath(import.meta.url));
const VALID_WEBP = new Uint8Array(readFileSync(resolve(__dir, 'fixtures/signature.webp')));
const VALID_WEBP_B64 = Buffer.from(VALID_WEBP).toString('base64');

function countingDb(inner: ISqlDatabase) {
  let count = 0;
  const db: ISqlDatabase = {
    prepare(sql: string) {
      const stmt = inner.prepare(sql);
      const wrap = (s: typeof stmt): typeof stmt => ({
        ...s,
        bind: (...values: unknown[]) => wrap(s.bind(...values)),
        first: <T = Record<string, unknown>>() => {
          count += 1;
          return s.first<T>();
        },
        all: <T = Record<string, unknown>>() => {
          count += 1;
          return s.all<T>();
        },
        run: () => {
          count += 1;
          return s.run();
        },
      });
      return wrap(stmt);
    },
    batch(statements) {
      count += 1;
      return inner.batch(statements);
    },
  };
  return {
    db,
    queries: () => count,
    reset: () => {
      count = 0;
    },
  };
}

async function setupMediaV2Fixture() {
  const raw = migrated();
  const baseDb = d1Like(raw);
  const counted = countingDb(baseDb);
  const registry = new SqlRegistry(baseDb);
  const sessions = new SqlIdentitySessions(baseDb);
  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateKey = { ...(await crypto.subtle.exportKey('jwk', generated.privateKey)), alg: 'ES256', kid: 'k1' };
  const keys = new AccessKeyRepository({ keys: [privateKey] }, 'k1');
  const policy = new AccessPassPolicy({ issuer: 'https://auth.invalid', audience: 'mosetta:media' });
  const manager = new IdentitySessionManager(policy, keys, sessions);
  const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()));

  const blobs = new Map<string, unknown>();
  const thumbs = new Map<string, Uint8Array>();

  const setupProject = async (subdomain: string) => {
    const owner = await registry.signIn({ issuer: 'https://oidc.invalid', subject: `owner-${subdomain}`, login: `owner-${subdomain}` });
    await registry.setProjectLimit(owner, 5);
    const created = await registry.create({ subdomain, owner });
    if (!created.ok) throw new Error('expected project');
    const projectId = created.project.id;
    await registry.setStatus(projectId, 'active');
    raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(projectId);
    const catalogues = new SqlProjectResourceCatalogues(baseDb);
    const sourceKey = createHash('sha256').update(subdomain).digest('hex');
    const initial = await catalogues.source(projectId);
    await catalogues.bindSource(projectId, initial.sourceGeneration, sourceKey);
    const physical = {
      projectId, profileId: 'p1',
      endpoint: 'https://s3.invalid/', privateBucket: 'private-b', privatePrefix: `p/${subdomain}/`,
      publicBucket: 'public-b', publicPrefix: `p/${subdomain}/`, publicBase: `https://cdn.invalid/${subdomain}`,
    };
    const fp = await mediaStorageFingerprint(physical);
    const binding = { ...physical, bindingId: crypto.randomUUID(), physicalFingerprint: fp };
    raw.prepare(`INSERT INTO project_media_storage_bindings (${MEDIA_BINDING_COLUMNS},created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,0)`)
      .run(...mediaBindingValues(binding));
    const pass = await manager.open({ personId: owner.id, kind: 'session', label: 'web' });
    return { projectId, owner, pass, sourceKey, bindingId: binding.bindingId, fp };
  };

  const seedAsset = (
    projectId: string,
    opts: {
      readonly idx: number;
      readonly name: string;
      readonly title?: string;
      readonly description?: string;
      readonly type?: string;
      readonly published?: boolean;
      readonly createdAt?: number;
      readonly width?: number | null;
      readonly height?: number | null;
      readonly thumbKey?: string | null;
      readonly sha256?: string;
    },
  ) => {
    const resourceId = crypto.randomUUID();
    const incarnation = crypto.randomUUID();
    const type = opts.type ?? 'image/png';
    const sha256 = opts.sha256 ?? createHash('sha256').update(`${projectId}:${opts.idx}:${opts.name}`).digest('hex');
    const finalKey = `media/${resourceId}/2026/12/${String(opts.idx).padStart(5, '0')}-${opts.name}`;
    const savedKey = `saved/${projectId}/${resourceId}/${incarnation}/${sha256}`;
    raw.prepare(`INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
      VALUES (?, ?, 'media', ?, ?, 'common', 1, 'live')`).run(projectId, resourceId, finalKey, incarnation);
    raw.prepare(`INSERT INTO media_saved_resources (project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation, saved_key, saved_version, sha256, size, content_type, md5, final_key)
      VALUES (?, ?, ?, ?, 'src', 1, ?, 'v1', ?, ?, ?, NULL, ?)`)
      .run(projectId, resourceId, incarnation, crypto.randomUUID(), savedKey, sha256, 2048 + opts.idx, type, finalKey);
    const title = opts.title ?? opts.name.replace(/\.[^.]+$/, '');
    const description = opts.description ?? '';
    const aspectRatio = opts.width && opts.height ? Math.round((opts.width / opts.height) * 10_000) / 10_000 : null;
    raw.prepare(`INSERT INTO media_library (project_id, resource_id, original_name, created_at, title, description, width, height, aspect_ratio, thumb_key, search_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(projectId, resourceId, opts.name, opts.createdAt ?? (1_700_000_000_000 + opts.idx), title, description, opts.width ?? null, opts.height ?? null, aspectRatio, opts.thumbKey ?? null, `${title} ${description} ${opts.name}`.toLowerCase());
    const publicUrl = `https://cdn.invalid/site/${finalKey}`;
    if (opts.published) {
      raw.prepare(`INSERT INTO media_resource_publications (project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state)
        VALUES (?, ?, ?, ?, 'd', ?, 'pv1', 'r', 'published')`)
        .run(projectId, resourceId, incarnation, crypto.randomUUID(), publicUrl);
    }
    return { resourceId, incarnation, finalKey, publicUrl, sha256, reference: `/__mosetta__/media/resource/${resourceId}/${incarnation}` };
  };

  const backend: IMediaStorageBackend = {
    open: (source, _providers, binding) => Promise.resolve({
      storage: {
        projectId: source.project.id, bindingId: binding.bindingId, physicalFingerprint: binding.physicalFingerprint,
        sourceKey: source.sourceKey!, sourceGeneration: source.sourceGeneration,
        issue: () => Promise.resolve({ method: 'PUT' as const, url: 'https://s3.invalid/stage', headers: {} }),
        inspectStage: () => Promise.reject(new Error('unused')),
        discardExpired: () => Promise.resolve(undefined),
        save: () => Promise.reject(new Error('unused')),
        inspectSaved: () => Promise.reject(new Error('unused')),
        publish: () => Promise.reject(new Error('unused')),
        read: (asset) => Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200, headers: { 'content-type': asset.type },
        })),
        publicUrl: (key) => `${binding.publicBase}/${key}`,
      } satisfies IMediaStorageBinding,
    }),
  };

  const permissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })), Date.now, 0);
  const runtime = new PortableMediaRuntime({
    database: counted.db,
    backend,
    permissions,
    providers: () => [
      { name: 'pub', source: 'host', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://cdn.invalid/' } },
    ],
    previewKey: 'secret',
    verifier: () => ({ ttlMs: 60_000, verifier }),
  });

  const postLibrary = (projectId: string, token: string, body: Record<string, unknown>) => runtime.createController(projectId).fetch(new Request('https://site.invalid/__mosetta__/media/library', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

  return { raw, baseDb, counted, setupProject, seedAsset, blobs, thumbs, runtime, postLibrary, backend, permissions, verifier };
}

describe('PM-0087 Media 2.0 backend', () => {
  it('paginates 1,050 files in O(1) SQL (48 per page, cursor, totalCount, filters, fuzzy/layout search)', async () => {
    const f = await setupMediaV2Fixture();
    const small = await f.setupProject('small');
    const big = await f.setupProject('big');

    for (let i = 0; i < 5; i += 1) {
      f.seedAsset(small.projectId, { idx: i, name: `small-${i}.png`, published: i % 2 === 0 });
    }
    f.raw.exec('BEGIN');
    for (let i = 0; i < 1050; i += 1) {
      const isVideo = i % 10 === 0;
      const name = i === 777 ? 'mountain-sunset.png' : i === 888 ? 'katalog-tovarov.png' : `asset-${String(i).padStart(4, '0')}.${isVideo ? 'mp4' : 'png'}`;
      const title = i === 777 ? 'Mountain Sunset' : i === 888 ? 'Каталог товаров' : `Photo ${i}`;
      f.seedAsset(big.projectId, {
        idx: i,
        name,
        title,
        description: i === 777 ? 'Alpine twilight view' : '',
        type: isVideo ? 'video/mp4' : 'image/png',
        published: i % 3 === 0,
        width: isVideo ? 1920 : 1200,
        height: isVideo ? 1080 : 800,
      });
    }
    f.raw.exec('COMMIT');

    f.counted.reset();
    const smallRes = await f.postLibrary(small.projectId, small.pass.accessToken, { action: 'list' });
    expect(smallRes.status).toBe(200);
    const smallQueries = f.counted.queries();

    f.counted.reset();
    const page1Res = await f.postLibrary(big.projectId, big.pass.accessToken, { action: 'list' });
    expect(page1Res.status).toBe(200);
    expect(f.counted.queries()).toBe(smallQueries);
    const page1 = await page1Res.json() as { items: Array<{ resourceId: string; width?: number; height?: number; aspectRatio?: number }>; totalCount: number; nextCursor: string | null };
    expect(page1.items).toHaveLength(48);
    expect(page1.totalCount).toBe(1050);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.items[0].width).toBe(1200);
    expect(page1.items[0].height).toBe(800);
    expect(page1.items[0].aspectRatio).toBe(1.5);

    // Cursor page 2 has 48 distinct items
    const page2Res = await f.postLibrary(big.projectId, big.pass.accessToken, { action: 'list', cursor: page1.nextCursor });
    const page2 = await page2Res.json() as { items: Array<{ resourceId: string }>; totalCount: number; nextCursor: string | null };
    expect(page2.items).toHaveLength(48);
    expect(page2.totalCount).toBe(1050);
    const page1Ids = new Set(page1.items.map((x) => x.resourceId));
    expect(page2.items.some((x) => page1Ids.has(x.resourceId))).toBe(false);

    // Server-side kind + publication filter
    const videoRes = await f.postLibrary(big.projectId, big.pass.accessToken, { action: 'list', kind: 'video', publication: 'published' });
    const videoPage = await videoRes.json() as { items: Array<{ type: string; published: boolean }>; totalCount: number };
    expect(videoPage.totalCount).toBe(35);
    expect(videoPage.items.every((item) => item.type === 'video/mp4' && item.published)).toBe(true);

    // Typo-tolerant search ('mountian' -> 'Mountain Sunset')
    const typoRes = await f.postLibrary(big.projectId, big.pass.accessToken, { action: 'list', query: 'mountian' });
    const typoPage = await typoRes.json() as { items: Array<{ title: string }>; totalCount: number };
    expect(typoPage.totalCount).toBeGreaterThanOrEqual(1);
    expect(typoPage.items[0].title).toBe('Mountain Sunset');

    // Wrong keyboard layout search (RU -> EN: 'ьщгтефшт' -> 'mountain'; EN -> RU: 'rfnfkju' -> 'каталог')
    const ruLayoutRes = await f.postLibrary(big.projectId, big.pass.accessToken, { action: 'list', query: 'ьщгтефшт' });
    const ruLayoutPage = await ruLayoutRes.json() as { items: Array<{ title: string }> };
    expect(ruLayoutPage.items[0].title).toBe('Mountain Sunset');

    const enLayoutRes = await f.postLibrary(big.projectId, big.pass.accessToken, { action: 'list', query: 'rfnfkju' });
    const enLayoutPage = await enLayoutRes.json() as { items: Array<{ title: string }> };
    expect(enLayoutPage.items[0].title).toBe('Каталог товаров');
  });

  it('detects publicUrl and Markdown image references (re-indexing legacy v1 rows) and blocks delete', async () => {
    const f = await setupMediaV2Fixture();
    const docs = await f.setupProject('docs-site');
    const diagram = f.seedAsset(docs.projectId, { idx: 1, name: 'architecture-diagram.png', published: true });
    const paletteImg = f.seedAsset(docs.projectId, { idx: 2, name: 'frontend-render-tree.jpg', published: true });
    const unused = f.seedAsset(docs.projectId, { idx: 3, name: 'orphan.png', published: true });

    // Seed a published docs page whose Markdown references the diagram via publicUrl and palette asset via mosetta-palette-asset:<sha256> (with legacy v2 empty media_blob_refs row!)
    const pageId = crypto.randomUUID();
    f.raw.prepare('INSERT INTO resource_ownership VALUES (?, ?, \'pages\', \'pages/architecture\', ?, \'common\', 1, \'live\')')
      .run(docs.projectId, pageId, crypto.randomUUID());
    f.raw.prepare('INSERT INTO project_content_entities(project_id, resource_id, kind, name, live_rev) VALUES (?, ?, \'pages\', \'architecture\', 1)')
      .run(docs.projectId, pageId);
    f.raw.prepare('INSERT INTO project_content_versions(project_id, resource_id, rev, status, blob_key, blob_sha256, created_at_ms) VALUES (?, ?, 1, \'published\', \'blobs/arch.json\', \'sha\', 10)')
      .run(docs.projectId, pageId);
    // Simulate pre-v3 index_version = 2 row where mosetta-palette-asset:<sha256> was missed
    f.raw.prepare('INSERT INTO media_blob_refs(project_id, blob_key, refs_json, index_version) VALUES (?, \'blobs/arch.json\', \'[]\', 2)')
      .run(docs.projectId);

    const docsBlob = {
      id: 'root',
      children: [
        {
          type: 'markdown',
          settings: { body: `# Architecture\n\n![System overview](${diagram.publicUrl})\n` },
        },
        {
          type: '@mosetta/docs@0.0.44/diagram',
          settings: { src: `mosetta-palette-asset:${paletteImg.sha256}.jpg`, alt: 'Render Tree' },
        },
      ],
    };
    const gate = new MediaResourceGate({
      database: f.baseDb,
      projectId: docs.projectId,
      authority: null,
      continuations: {} as never,
      storage: (await f.backend.open(
        { project: { id: docs.projectId } as never, sourceKey: docs.sourceKey, sourceGeneration: 1, revision: 1, hash: 'h', entries: [] },
        [],
        { projectId: docs.projectId, bindingId: docs.bindingId, profileId: 'p1', endpoint: 'https://s3.invalid/', privateBucket: 'private-b', privatePrefix: 'p/docs/', publicBucket: 'public-b', publicPrefix: 'p/docs/', publicBase: 'https://cdn.invalid/docs', physicalFingerprint: docs.fp },
      )).storage,
    });
    const lib = new MediaLibrary(gate, {
      reads: () => Promise.resolve({
        confirmReadableBatch: (items: ReadonlyArray<{ resourceId: string }>) => Promise.resolve(new Set(items.map((x) => x.resourceId))),
        checkpoint: () => undefined,
      } as never),
      readBlob: (key: string) => Promise.resolve(key === 'blobs/arch.json' ? docsBlob : null),
    });

    // Listing triggers v2 -> v3 re-index and finds both Markdown publicUrl and mosetta-palette-asset:<sha256> references!
    const listed = await lib.run({ action: 'list' }) as { items: Array<{ resourceId: string; inUse: boolean; usages: Array<{ key: string; published: boolean }> }> };
    const diagItem = listed.items.find((x) => x.resourceId === diagram.resourceId)!;
    const paletteItem = listed.items.find((x) => x.resourceId === paletteImg.resourceId)!;
    const orphanItem = listed.items.find((x) => x.resourceId === unused.resourceId)!;
    expect(diagItem.inUse).toBe(true);
    expect(diagItem.usages).toEqual([expect.objectContaining({ key: 'architecture', published: true })]);
    expect(paletteItem.inUse).toBe(true);
    expect(paletteItem.usages).toEqual([expect.objectContaining({ key: 'architecture', published: true })]);
    expect(orphanItem.inUse).toBe(false);

    // Unused-only filter in SQL excludes the Markdown-referenced diagram!
    const unusedOnly = await lib.run({ action: 'list', unused: true }) as { items: Array<{ resourceId: string }>; totalCount: number };
    expect(unusedOnly.totalCount).toBe(1);
    expect(unusedOnly.items[0].resourceId).toBe(unused.resourceId);

    // Delete on diagram is blocked with 409 MEDIA_IN_USE
    const delRes = await f.postLibrary(docs.projectId, docs.pass.accessToken, {
      action: 'delete', resourceId: diagram.resourceId, incarnation: diagram.incarnation,
    });
    expect(delRes.status).toBe(409);
    expect(await delRes.json()).toMatchObject({ error: { code: 'MEDIA_IN_USE' } });
  });

  it('checks sha256 duplicates, saves dimensions + WebP thumbnail, and serves ?variant=thumb with headers', async () => {
    const f = await setupMediaV2Fixture();
    const site = await f.setupProject('site');
    const photo = f.seedAsset(site.projectId, { idx: 1, name: 'hero.jpg', published: false });

    // Check duplicate by sha256
    const dupRes = await f.postLibrary(site.projectId, site.pass.accessToken, {
      action: 'checkDuplicate', sha256: photo.sha256,
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toMatchObject({ duplicate: { resourceId: photo.resourceId } });

    const missingDup = await f.postLibrary(site.projectId, site.pass.accessToken, {
      action: 'checkDuplicate', sha256: '0'.repeat(64),
    });
    expect(await missingDup.json()).toEqual({ duplicate: null });

    // Save metadata + WebP thumbnail via custom controller with in-memory thumb store
    const storedThumbs = new Map<string, Uint8Array>();
    const thumbStore = {
      put: (key: string, bytes: Uint8Array) => {
        storedThumbs.set(key, bytes);
        return Promise.resolve();
      },
      get: (key: string) => {
        const bytes = storedThumbs.get(key);
        return Promise.resolve(bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : null);
      },
    };
    const resController = new PortableMediaRuntime({
      database: f.baseDb,
      backend: f.backend,
      permissions: f.permissions,
      providers: () => [],
      previewKey: 'secret',
      verifier: () => ({ ttlMs: 0, verifier: f.verifier }),
    }).createController(site.projectId);

    // Invalid (non-WebP) thumbnail is rejected with 400
    const badThumb = await resController.fetch(new Request('https://site.invalid/__mosetta__/media/library', {
      method: 'POST',
      headers: { authorization: `Bearer ${site.pass.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'saveMeta',
        resourceId: photo.resourceId,
        incarnation: photo.incarnation,
        metadata: { title: 'Hero Banner', description: 'Sunset over sea', width: 1600, height: 900 },
        thumbBase64: Buffer.from('not-a-webp-image-at-all-123456').toString('base64'),
      }),
    }));
    expect(badThumb.status).toBe(400);

    // Valid WebP thumbnail + dimensions succeed via RootMediaResources with thumbStore
    const { RootMediaResources } = await import('../src/mediaResources');
    const { FixedCredentialResourceAuthority, FixedCredentialStoreReadAuthority, MaterializedProjectAuthorization } = await import('@mosetta/host-platform/authorities');
    const { CurrentIdentity, CurrentProjectAccess, IdentityContinuations } = await import('@mosetta/identity');
    const { SqlIdentitySessions: Sessions, SqlProjectResourceCatalogues: Catalogues, SqlRegistry: Reg, SqlResourceReadGuard } = await import('@mosetta/tenancy');
    const sessions = new Sessions(f.baseDb);
    const currentId = new CurrentIdentity(sessions, sessions);
    const catalogues = new Catalogues(f.baseDb);
    const current = new CurrentProjectAccess(
      sessions, sessions,
      new MaterializedProjectAuthorization(catalogues, new Reg(f.baseDb), site.sourceKey, () => [
        { name: 'pub', source: 'host', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://cdn.invalid/' } },
      ], f.permissions),
      Date.now, 0,
    );
    const auth = new FixedCredentialResourceAuthority(
      site.pass.accessToken, f.verifier, current,
      ({ ownership }) => ({ permission: 'content.read', scopeId: ownership.scopeId! }),
    ).authority;
    const readGuard = new SqlResourceReadGuard(f.baseDb);
    const boundSource = await catalogues.source(site.projectId);
    const resources = new RootMediaResources({
      database: f.baseDb,
      projectId: site.projectId,
      authority: auth,
      continuations: new IdentityContinuations(currentId, current),
      storage: (await f.backend.open(
        boundSource,
        [],
        { projectId: site.projectId, bindingId: site.bindingId, profileId: 'p1', endpoint: 'https://s3.invalid/', privateBucket: 'private-b', privatePrefix: 'p/site/', publicBucket: 'public-b', publicPrefix: 'p/site/', publicBase: 'https://cdn.invalid/site', physicalFingerprint: site.fp },
      )).storage,
      reads: () => FixedCredentialStoreReadAuthority.bind(site.projectId, site.pass.accessToken, f.verifier, current, {
        lookup: readGuard.lookup.bind(readGuard),
        list: readGuard.list.bind(readGuard),
        confirm: readGuard.confirm.bind(readGuard),
        confirmBatch: readGuard.confirmMediaBatch.bind(readGuard),
      }, currentId),
      thumbs: thumbStore,
    });

    const saved = await resources.library({
      action: 'saveMeta',
      resourceId: photo.resourceId,
      incarnation: photo.incarnation,
      metadata: { title: 'Hero Banner', description: 'Sunset over sea', width: 1600, height: 900 },
      thumbBase64: VALID_WEBP_B64,
    }) as { ok: boolean; item: { width: number; height: number; aspectRatio: number; thumbUrl: string } };
    expect(saved.ok).toBe(true);
    expect(saved.item.width).toBe(1600);
    expect(saved.item.height).toBe(900);
    expect(saved.item.aspectRatio).toBeCloseTo(1.7778, 3);
    expect(saved.item.thumbUrl).toBe(`${photo.reference}?variant=thumb`);
    expect(storedThumbs.size).toBe(1);

    // Serving ?variant=thumb returns WebP with immutable cache & dimension headers
    const thumbRes = await resources.read({ resourceId: photo.resourceId, incarnation: photo.incarnation, variant: 'thumb' });
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get('content-type')).toBe('image/webp');
    expect(thumbRes.headers.get('cache-control')).toContain('immutable');
    expect(thumbRes.headers.get('x-mosetta-media-width')).toBe('1600');
    expect(thumbRes.headers.get('x-mosetta-media-height')).toBe('900');
    expect(new Uint8Array(await thumbRes.arrayBuffer())).toEqual(VALID_WEBP);

    // Serving original also includes dimension headers
    const origRes = await resources.read({ resourceId: photo.resourceId, incarnation: photo.incarnation });
    expect(origRes.status).toBe(200);
    expect(origRes.headers.get('x-mosetta-media-width')).toBe('1600');
    expect(origRes.headers.get('x-mosetta-media-height')).toBe('900');
  });
});
