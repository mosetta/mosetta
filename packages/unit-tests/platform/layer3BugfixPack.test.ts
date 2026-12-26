import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createContentSchemas, prefabReference } from '../../content/src/content';
import { RootContentExecutor } from '../../host-platform/src/authorities';
import { isManagedRoute, isSafePageRoutePattern } from '../../host-platform/src/authorities/content/managedRoutes';
import { issuePreview, openPreview, previewFetch } from '../../host-platform/src/authorities/previewAuthority';
import { sharePreview } from '../../host-platform/src/host/hostPreviewDoors';
import type { IHostConfig } from '../../host-platform/src/host/hostConfigTypes';
import type { IListedObject, IPutMeta, IStoreCapability, IStoreConnector } from '../../stores/src/stores';
import { authorityFixture } from './contentExecutorFixture';
import { creationFixture } from './platformCreationFixture';
import { ensureDefaultSystemPaletteAttachments } from '../../../deploy/vps/seed.mjs';

const PAGE_REF = 'project@1.0.0/Page';

class MemoryStore implements IStoreCapability {
  readonly data = new Map<string, { body: string; etag: string }>();

  #v = 0;

  get(key: string): Promise<Response> {
    const item = this.data.get(key);
    return Promise.resolve(item ? new Response(item.body, { headers: { etag: item.etag } }) : new Response(null, { status: 404 }));
  }

  conditionalGet(key: string): Promise<Response> {
    return this.get(key);
  }

  list(): Promise<IListedObject[]> {
    return Promise.resolve([]);
  }

  put(key: string, body: string | Uint8Array, _meta?: IPutMeta): Promise<Response> {
    const etag = `"${++this.#v}"`;
    this.data.set(key, { body: typeof body === 'string' ? body : new TextDecoder().decode(body), etag });
    return Promise.resolve(new Response(null, { status: 204, headers: { etag } }));
  }

  delete(key: string): Promise<Response> {
    this.data.delete(key);
    return Promise.resolve(new Response(null, { status: 204 }));
  }
}

describe('PM-0140: default @mosetta/media-library and @mosetta/telemetry attachments', () => {
  it('guarantees newly allocated projects inherit @mosetta/media-library whenever registered in tile_palettes', async () => {
    const f = await creationFixture();
    const now = new Date().toISOString();
    const mediaProjectId = crypto.randomUUID();
    f.db.prepare('INSERT INTO projects(id, subdomain, namespace, status, ready, mode, storage_prefix, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)').run(
      mediaProjectId, 'media', 'media', 'active', 'shared', `projects/${mediaProjectId}/`, now,
    );
    f.db.prepare('INSERT INTO tile_palettes(id, brand, project_id, created_at) VALUES (?, ?, ?, ?)').run(
      'pal_media_test', '@mosetta/media-library', mediaProjectId, now,
    );

    const intent = await f.intent('withmedia');
    const allocated = await f.ledger().allocate(intent);
    expect(allocated.ok).toBe(true);

    const brands = (f.db.prepare('SELECT brand FROM palette_attachments WHERE project_id = ?').all(intent.project.id) as { brand: string }[]).map((r) => r.brand);
    expect(brands).toContain('@mosetta/media-library');
  });

  it('seed.mjs ensureDefaultSystemPaletteAttachments attaches media-library to template/docs/landing and telemetry+capabilities to docs/landing', async () => {
    const f = await creationFixture();
    const now = new Date().toISOString();
    const addProject = (subdomain: string) => {
      const id = crypto.randomUUID();
      f.db.prepare('INSERT INTO projects(id, subdomain, namespace, status, ready, mode, storage_prefix, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)').run(
        id, subdomain, subdomain, 'active', 'shared', `projects/${id}/`, now,
      );
      return id;
    };
    const templateRow = f.db.prepare('SELECT id FROM projects WHERE subdomain = \'template\' AND status = \'active\'').get() as { id: string } | undefined;
    const templateId = templateRow?.id ?? addProject('template');
    const docsId = addProject('docs');
    const landingId = addProject('landing');
    const mediaId = addProject('media');
    const telemetryId = addProject('telemetry');
    f.db.prepare('INSERT INTO tile_palettes(id, brand, project_id, created_at) VALUES (?, ?, ?, ?)').run('pal_m', '@mosetta/media-library', mediaId, now);
    f.db.prepare('INSERT INTO tile_palettes(id, brand, project_id, created_at) VALUES (?, ?, ?, ?)').run('pal_t', '@mosetta/telemetry', telemetryId, now);

    const hranaLike = {
      query: async (sql: string, params: unknown[] = []) => (await f.sql.prepare(sql).bind(...params).all()).results,
      batch: async (stmts: { sql: string; params: unknown[] }[]) => f.sql.batch(stmts.map((s) => f.sql.prepare(s.sql).bind(...s.params))),
    };

    const first = await ensureDefaultSystemPaletteAttachments(hranaLike, { now, telemetryVersion: '0.1.6' });
    expect(first).toEqual({ attached: 5, capabilities: 2 });
    // Idempotent second run does not fail.
    await expect(ensureDefaultSystemPaletteAttachments(hranaLike, { now, telemetryVersion: '0.1.6' })).resolves.toEqual({ attached: 5, capabilities: 2 });

    const brandsOf = (projectId: string) => (f.db.prepare('SELECT brand FROM palette_attachments WHERE project_id = ? ORDER BY brand').all(projectId) as { brand: string }[]).map((r) => r.brand);
    expect(brandsOf(templateId)).toContain('@mosetta/media-library');
    expect(brandsOf(docsId)).toEqual(expect.arrayContaining(['@mosetta/media-library', '@mosetta/telemetry']));
    expect(brandsOf(landingId)).toEqual(expect.arrayContaining(['@mosetta/media-library', '@mosetta/telemetry']));

    for (const projectId of [docsId, landingId]) {
      const cap = f.db.prepare('SELECT source, palette, required_json, granted_json FROM project_palette_capabilities WHERE project_id = ? AND palette = ?').get(projectId, '@mosetta/telemetry');
      expect(cap).toEqual({
        source: 'telemetry',
        palette: '@mosetta/telemetry',
        required_json: '["host.outbound"]',
        granted_json: '["host.outbound"]',
      });
    }
  });
});

describe('PM-0136: server-side rejection of leading/repeated slashes in page routes', () => {
  it('validates route patterns strictly in isSafePageRoutePattern and isManagedRoute', () => {
    expect(isSafePageRoutePattern('/')).toBe(true);
    expect(isSafePageRoutePattern('/foo/bar')).toBe(true);
    expect(isSafePageRoutePattern('/blog/{slug}')).toBe(true);
    expect(isSafePageRoutePattern('/search?next=https://example.com')).toBe(true);

    expect(isSafePageRoutePattern('//foo//bar')).toBe(false);
    expect(isSafePageRoutePattern('//evil.com/path')).toBe(false);
    expect(isSafePageRoutePattern('/foo//bar')).toBe(false);
    expect(isSafePageRoutePattern('/foo\\bar')).toBe(false);
    expect(isSafePageRoutePattern('foo/bar')).toBe(false);
    expect(isManagedRoute('/foo//bar')).toBe(false);
    expect(isManagedRoute('//foo//bar')).toBe(false);
  });

  it('rejects //foo//bar on create, save, and publish in RootContentExecutor and in sharePreview', async () => {
    const f = await authorityFixture(10_000, false);
    const store = new MemoryStore();
    const executor = new RootContentExecutor({
      database: f.sql,
      authority: f.root.authority,
      binding: {
        projectId: f.projectId,
        sourceKey: f.sourceKey,
        sourceGeneration: (await f.catalogue.source(f.projectId)).sourceGeneration,
        open: () => store,
      },
      schemas: createContentSchemas(z),
      catalogue: {
        descriptors: () => Promise.resolve([{
          id: `${PAGE_REF}/component`,
          reference: { namespace: 'project', name: 'Page', version: '1.0.0', type: 'component' as const },
          isRoot: true,
        }]),
      },
    });

    for (const badPattern of ['//foo//bar', '/foo//bar', '//evil.com', '/a\\b']) {
      const created = await executor.create({
        kind: 'pages',
        name: 'badRoute',
        scopeId: 'common',
        document: { id: 'root', reference: PAGE_REF, pattern: badPattern, children: [] },
      });
      expect(created).toEqual({ ok: false, code: 'INVALID_INPUT' });
    }

    const okCreated = await executor.create({
      kind: 'pages',
      name: 'goodPage',
      scopeId: 'common',
      document: { id: 'root', reference: PAGE_REF, pattern: '/good/page', children: [] },
    });
    expect(okCreated.ok).toBe(true);
    if (!okCreated.ok) throw new Error('expected ok');

    const badSave = await executor.save({
      target: okCreated.target,
      draftId: okCreated.draftId,
      document: { id: 'root', reference: PAGE_REF, pattern: '//foo//bar', seq: 2, children: [] },
    });
    expect(badSave).toEqual({ ok: false, code: 'INVALID_INPUT' });

    // Even if a legacy draft blob already had //foo//bar stored before this fix, publish must reject it.
    const legacyDraftKey = [...store.data.keys()][0];
    const legacyDoc = JSON.parse(store.data.get(legacyDraftKey)!.body) as Record<string, unknown>;
    await store.put(legacyDraftKey, JSON.stringify({ ...legacyDoc, pattern: '//foo//bar' }));
    const badPublish = await executor.publish({ target: okCreated.target, draftId: okCreated.draftId });
    expect(badPublish).toMatchObject({ ok: false, code: 'PUBLISH_VALIDATION' });

    const shareRes = await sharePreview(
      new Request('https://site.invalid/__mosetta__/preview/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ previewToken: 'goodPage.r1', path: '//foo//bar' }),
      }),
      { sessionSecret: 'unit-test-preview-session-secret-32b', providers: [] } as unknown as IHostConfig,
      { session: { sub: 'u1', via: 'oidc', login: 'u1', iat: 1, exp: 9_999_999_999 } },
    );
    expect(shareRes.status).toBe(400);
  });
});

describe('PM-0137: graceful degradation of deleted project prefabs in previewFetch', () => {
  it('strips deleted project prefabs while preserving inner children and live prefabs', async () => {
    const f = await authorityFixture(10_000, false);
    const store = new MemoryStore();
    const executor = new RootContentExecutor({
      database: f.sql,
      authority: f.root.authority,
      binding: {
        projectId: f.projectId,
        sourceKey: f.sourceKey,
        sourceGeneration: (await f.catalogue.source(f.projectId)).sourceGeneration,
        open: () => store,
      },
      schemas: createContentSchemas(z),
      catalogue: {
        descriptors: () => Promise.resolve([
          { id: `${PAGE_REF}/component`, reference: { namespace: 'project', name: 'Page', version: '1.0.0', type: 'component' as const }, isRoot: true },
          { id: '@mosetta/ui-kit-react@0.0.15/heading/component', reference: { namespace: '@mosetta/ui-kit-react', name: 'heading', version: '0.0.15', type: 'component' as const } },
          { id: '@mosetta/ui-kit-react@0.0.15/text/component', reference: { namespace: '@mosetta/ui-kit-react', name: 'text', version: '0.0.15', type: 'component' as const } },
        ]),
      },
    });

    // 1. Create and publish two project prefabs: qaBanner and stillAlive.
    const pfBanner = await executor.create({
      kind: 'prefabs',
      name: 'qaBanner',
      scopeId: 'common',
      document: { root: { id: 'pf-b', reference: PAGE_REF, children: [] } },
    });
    if (!pfBanner.ok) throw new Error('qaBanner create failed');
    expect((await executor.publish({ target: pfBanner.target, draftId: pfBanner.draftId })).ok).toBe(true);

    const pfAlive = await executor.create({
      kind: 'prefabs',
      name: 'stillAlive',
      scopeId: 'common',
      document: { root: { id: 'pf-a', reference: PAGE_REF, children: [] } },
    });
    if (!pfAlive.ok) throw new Error('stillAlive create failed');
    expect((await executor.publish({ target: pfAlive.target, draftId: pfAlive.draftId })).ok).toBe(true);

    // 2. Create and publish page p1 referencing both prefabs + its own block + child inside qaBanner.
    const pageCreated = await executor.create({
      kind: 'pages',
      name: 'p1',
      scopeId: 'common',
      document: {
        id: 'root',
        reference: PAGE_REF,
        pattern: '/p1',
        children: [
          { id: 'own-heading', reference: '@mosetta/ui-kit-react@0.0.15/heading', children: [] },
          {
            id: 'deleted-prefab-node',
            reference: prefabReference('project', 'qaBanner'),
            slot: 'main',
            children: [
              { id: 'inside-deleted', reference: '@mosetta/ui-kit-react@0.0.15/text', children: [] },
            ],
          },
          { id: 'live-prefab-node', reference: prefabReference('project', 'stillAlive'), children: [] },
        ],
      },
    });
    if (!pageCreated.ok) throw new Error('p1 create failed');
    expect((await executor.publish({ target: pageCreated.target, draftId: pageCreated.draftId })).ok).toBe(true);

    // 3. Delete qaBanner prefab.
    expect((await executor.delete({ target: pfBanner.target })).ok).toBe(true);

    // 4. Fetch preview for p1.r1: qaBanner is gracefully pruned, inner child & live prefab survive.
    const contentProvider: IStoreConnector = {
      name: 'content',
      store: 'content',
      intent: 'read',
      connector: { transport: 'web', url: 'https://content.invalid/' },
    };
    const previewConfig = {
      database: f.sql,
      ttlMs: 10_000,
      verifier: f.verifier,
      providers: () => [contentProvider, ...f.providers],
      permissions: f.permissions,
      ticketKey: 'unit-test-ticket-key-32-bytes-long',
    };

    const grant = await issuePreview(previewConfig, f.projectId, f.tokens.accessToken, 'p1.r1', Date.now() + 60_000);
    const opened = await openPreview(previewConfig, f.projectId, 'p1.r1', grant);

    const res = await previewFetch(
      previewConfig,
      opened.props,
      new Request('https://preview.internal/get', {
        method: 'POST',
        body: JSON.stringify({ key: 'pages/p1/versions/1.json', etag: null }),
      }),
      (url) => {
        const key = new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url).pathname.replace(/^\/+/, '');
        return store.get(key);
      },
    );
    expect(res.status).toBe(200);
    const returned = (await res.json()) as { children: Array<{ id: string; reference: string; slot?: string }> };
    expect(returned.children.map((c) => c.id)).toEqual(['own-heading', 'inside-deleted', 'live-prefab-node']);
    expect(returned.children[1].slot).toBe('main');
    expect(returned.children[2].reference).toBe(prefabReference('project', 'stillAlive'));
  });
});
