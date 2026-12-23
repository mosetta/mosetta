import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDENTITY_HEADER } from '@mosetta/server-action/core';
import type { IStoreConnector } from '@mosetta/stores';
import { FactoryGate } from '../src/FactoryGate';
import { LineCompositionCache } from '../src/factory/lineComposer';
import { LineRunner } from '../src/factory/lineRunner';
import { SiteKnowledge } from '../src/factory/siteKnowledge';
import { sriOf } from '../src/factory/shared';
import { buildPreviewToken, parsePreviewToken, previewDocPath } from '../src/previewToken';
import { artifactPath } from '../src/router/closure';
import { fullGraphOf, tileDescriptorsOf } from '../src/scriptEntries';
import { ClosureLinker, tileHostBasesOf } from '../src/ssr/closureLinker';
import { SiteRequestHandler } from '../src/ssr/siteHandler';
import { createStoreCapability, storeGrantFor } from '../src/storeGrant';
import type { IResponseCache, IWorkerCode, IWorkerLoader } from '../src/types';

interface IFileEntry {
  readonly body: string;
  readonly etag: string;
  readonly cacheControl?: string;
}

interface IWorkbenchFixtureOptions {
  readonly projectId?: string;
  readonly learnedModuleCount?: number;
  readonly artifactSizeBytes?: number;
  readonly extraCatalogEntities?: number;
  readonly editorVersion?: string;
  readonly pinnedOldVersion?: string;
}

async function createWorkbenchSsrFixture(options: IWorkbenchFixtureOptions = {}) {
  const projectId = options.projectId ?? 'proj-a';
  const learnedModuleCount = options.learnedModuleCount ?? 24;
  const artifactSizeBytes = options.artifactSizeBytes ?? 8 * 1024;
  const extraCatalogEntities = options.extraCatalogEntities ?? 40;
  let editorVersion = options.editorVersion ?? '0.0.177';
  const pinnedOldVersion = options.pinnedOldVersion ?? '0.0.176';
  let epochSeq = 1;
  let manifestRev = 1;

  const pubOrigin = `https://${projectId}.code.test/pub/`;
  const privOrigin = `https://${projectId}.code.test/priv/`;
  const contentOrigin = `https://${projectId}.content.test/`;

  const files = new Map<string, IFileEntry>();
  const fetchCounts = new Map<string, number>();
  const padding = `//${'x'.repeat(artifactSizeBytes)}\n`;

  const addPublic = async (
    pubEntities: Array<Record<string, unknown>>,
    id: string,
    ver: string,
    name: string,
    type: string = 'component',
    deps: string[] = [],
  ) => {
    const code = `${padding}export default function factory(_req, exports) { exports.Component = () => "${id}"; }\n`;
    const integrity = await sriOf(code);
    const p = artifactPath(id);
    files.set(`${pubOrigin}${p}`, {
      body: code,
      etag: `"${integrity.slice(0, 16)}"`,
      cacheControl: 'public, max-age=31536000, immutable',
    });
    pubEntities.push({
      id,
      reference: { namespace: '@mosetta/editor', name, version: ver, type },
      file: p,
      integrity,
      assets: [],
      dependencies: deps,
    });
  };

  async function seedVersion(ver: string, epochTag: string, title = `workbench-${projectId}-${ver}`) {
    const pubEntities: Array<Record<string, unknown>> = [];
    const privEntities: Array<Record<string, unknown>> = [];

    const ssrId = `@mosetta/editor@${ver}/page/ssr`;
    const ssrCode = `export default { async fetch() { return new Response('${title}'); } };`;
    const ssrIntegrity = await sriOf(ssrCode);
    const ssrPath = artifactPath(ssrId);
    files.set(`${privOrigin}${ssrPath}`, {
      body: ssrCode,
      etag: `"ssr-${ver}"`,
      cacheControl: 'public, max-age=31536000, immutable',
    });
    privEntities.push({
      id: ssrId,
      reference: { namespace: '@mosetta/editor', name: 'page', version: ver, type: 'ssr' },
      file: ssrPath,
      integrity: ssrIntegrity,
      assets: [],
      dependencies: [],
    });

    const actionId = `@mosetta/editor@${ver}/content/server`;
    const actionCode = 'export default { async fetch() { return Response.json({ pages: [\'workbench\'] }); } };';
    const actionIntegrity = await sriOf(actionCode);
    files.set(`${privOrigin}${artifactPath(actionId)}`, {
      body: actionCode,
      etag: `"act-${ver}"`,
      cacheControl: 'public, max-age=31536000, immutable',
    });
    privEntities.push({
      id: actionId,
      reference: { namespace: '@mosetta/editor', name: 'content', version: ver, type: 'server' },
      file: artifactPath(actionId),
      integrity: actionIntegrity,
      assets: [],
      dependencies: [],
      offers: { actions: [{ name: 'listPages', description: '', input: {}, capabilities: [] }], handlers: [] },
    });

    await addPublic(pubEntities, `@mosetta/editor@${ver}/page/component`, ver, 'page', 'component');
    await addPublic(pubEntities, `@mosetta/editor@${ver}/page/script`, ver, 'page', 'script');
    await addPublic(pubEntities, `@mosetta/editor@${ver}/hostFallback/component`, ver, 'hostFallback');
    await addPublic(pubEntities, `@mosetta/editor@${ver}/workbenchHome/component`, ver, 'workbenchHome');

    const learnedDeps: string[] = [];
    for (let i = 0; i < learnedModuleCount; i++) {
      const chunkId = `@mosetta/editor@${ver}/wbChunk${i}/component`;
      await addPublic(pubEntities, chunkId, ver, `wbChunk${i}`);
      learnedDeps.push(chunkId);
    }
    await addPublic(pubEntities, `@mosetta/editor@${ver}/workbench/component`, ver, 'workbench', 'component', learnedDeps);

    for (let i = 0; i < extraCatalogEntities; i++) {
      await addPublic(pubEntities, `@mosetta/editor@${ver}/extra${i}/component`, ver, `extra${i}`);
    }

    // Also publish an older pinned version in index.json to verify keptCatalog preservation across narrow action reads
    const oldPubEntities: Array<Record<string, unknown>> = [];
    await addPublic(oldPubEntities, `@mosetta/editor@${pinnedOldVersion}/legacyPanel/component`, pinnedOldVersion, 'legacyPanel');
    files.set(`${pubOrigin}@mosetta/editor@${pinnedOldVersion}/manifest.json`, {
      body: JSON.stringify({ version: 1, pkg: '@mosetta/editor', release: pinnedOldVersion, entities: oldPubEntities }),
      etag: `"pub-rel-${pinnedOldVersion}"`,
      cacheControl: 'public, max-age=31536000, immutable',
    });
    files.set(`${privOrigin}@mosetta/editor@${pinnedOldVersion}/manifest.json`, {
      body: JSON.stringify({ version: 1, pkg: '@mosetta/editor', release: pinnedOldVersion, entities: [] }),
      etag: `"priv-rel-${pinnedOldVersion}"`,
      cacheControl: 'public, max-age=31536000, immutable',
    });

    files.set(`${pubOrigin}@mosetta/editor@${ver}/manifest.json`, {
      body: JSON.stringify({ version: 1, pkg: '@mosetta/editor', release: ver, entities: pubEntities }),
      etag: `"pub-rel-${ver}"`,
      cacheControl: 'public, max-age=31536000, immutable',
    });
    files.set(`${privOrigin}@mosetta/editor@${ver}/manifest.json`, {
      body: JSON.stringify({ version: 1, pkg: '@mosetta/editor', release: ver, entities: privEntities }),
      etag: `"priv-rel-${ver}"`,
      cacheControl: 'public, max-age=31536000, immutable',
    });

    const versions = ver === pinnedOldVersion ? [ver] : [ver, pinnedOldVersion];
    const indexObj = {
      version: 1,
      palettes: { '@mosetta/editor': { latest: ver, versions } },
    };
    files.set(`${pubOrigin}index.json`, { body: JSON.stringify(indexObj), etag: `"idx-pub-${epochTag}"` });
    files.set(`${privOrigin}index.json`, { body: JSON.stringify(indexObj), etag: `"idx-priv-${epochTag}"` });

    const prefabKey = `prefabs/workbench/versions/${manifestRev}.json`;
    files.set(`${contentOrigin}${prefabKey}`, {
      body: JSON.stringify({
        root: {
          id: 'workbench-root',
          reference: `@mosetta/editor@${ver}/page`,
          children: [{ id: 'workbench-shell', reference: `@mosetta/editor@${ver}/workbench`, children: [] }],
        },
      }),
      etag: `"pf-${manifestRev}"`,
    });

    const pageBlobKey = `pages/workbench/versions/${manifestRev}.json`;
    const pageDoc = {
      id: 'workbench',
      ssr: true,
      reference: `@mosetta/editor@${ver}/page`,
      pattern: '/workbench',
      fallback: `@mosetta/editor@${ver}/hostFallback`,
      settings: { title },
      children: [
        {
          id: 'platform-workbench',
          reference: '@acme/site@live/workbench/prefab',
          children: [{ id: 'workbench-home', reference: `@mosetta/editor@${ver}/workbenchHome`, children: [] }],
        },
      ],
    };
    files.set(`${contentOrigin}${pageBlobKey}`, {
      body: JSON.stringify(pageDoc),
      etag: `"wb-doc-${manifestRev}"`,
    });

    // Draft document for preview mode verification
    const previewToken = buildPreviewToken('workbench', 'draft01');
    const draftDocKey = previewDocPath(parsePreviewToken(previewToken)!);
    files.set(`${contentOrigin}${draftDocKey}`, {
      body: JSON.stringify({
        ...pageDoc,
        settings: { title: `${title}-DRAFT` },
      }),
      etag: `"wb-draft-${manifestRev}"`,
    });

    files.set(`${contentOrigin}manifest.json`, {
      body: JSON.stringify({
        version: 1,
        revision: manifestRev,
        generation: `gen-${manifestRev}`,
        config: { namespace: '@acme/site' },
        icon: null,
        routes: [{ pattern: '/workbench', name: 'workbench', rev: manifestRev, blob: pageBlobKey, private: true }],
        gone: [],
        prefabs: { workbench: { rev: manifestRev, blob: prefabKey } },
        roots: {
          v: 1,
          pages: {
            workbench: {
              root: `@mosetta/editor@${ver}/page`,
              refs: [
                `@mosetta/editor@${ver}/page`,
                `@mosetta/editor@${ver}/hostFallback`,
                `@mosetta/editor@${ver}/workbenchHome`,
                `@mosetta/editor@${pinnedOldVersion}/legacyPanel`,
              ],
              private: true,
            },
          },
          prefabs: {},
        },
      }),
      etag: `"manifest-${manifestRev}"`,
    });
  }

  await seedVersion(editorVersion, String(epochSeq));

  const fetchImpl: typeof fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const cleanUrl = `${url.origin}${url.pathname}`;
    fetchCounts.set(url.pathname, (fetchCounts.get(url.pathname) ?? 0) + 1);
    const entry = files.get(cleanUrl);
    if (!entry) return Promise.resolve(new Response(null, { status: 404 }));
    if (req.headers.get('if-none-match') === entry.etag) {
      return Promise.resolve(new Response(null, { status: 304, headers: { etag: entry.etag } }));
    }
    return Promise.resolve(new Response(entry.body, {
      status: 200,
      headers: {
        'content-type': cleanUrl.endsWith('.json') ? 'application/json' : 'application/javascript',
        etag: entry.etag,
        ...(entry.cacheControl ? { 'cache-control': entry.cacheControl } : {}),
      },
    }));
  };

  type TLoadedIsolate = {
    readonly workerCode: IWorkerCode;
    readonly fetch: (req: Request, bindings: Record<string, unknown>) => Promise<Response>;
  };
  const isolates = new Map<string, Promise<TLoadedIsolate>>();
  const requestedWorkerNames: string[] = [];
  let workerFactoryCalls = 0;

  const loader: IWorkerLoader = {
    get(name, factory) {
      requestedWorkerNames.push(name);
      let running = isolates.get(name);
      if (!running) {
        running = (async (): Promise<TLoadedIsolate> => {
          workerFactoryCalls++;
          const built: IWorkerCode = await factory();
          if (name.startsWith('sys:') || name.includes(':sa:')) {
            return {
              workerCode: built,
              fetch: () => Promise.resolve(Response.json({ pages: ['workbench'] })),
            };
          }
          const rawCatalog = built.modules['catalog.js'];
          const catSrc = typeof rawCatalog === 'string' ? rawCatalog : 'export default [];';
          const entities = JSON.parse(catSrc.replace(/^export default\s*/, '').replace(/;\s*$/, '')) as unknown[];
          const catalog = tileDescriptorsOf(entities);
          const graph = fullGraphOf(catalog);
          const providers = (built.env?.PROVIDERS ?? []) as { key?: string; publicBase: string }[];
          const descriptor = { catalog, graph, ...tileHostBasesOf(providers, catalog) };
          const base = providers[0]?.publicBase ?? pubOrigin;

          const handler = new SiteRequestHandler({
            substitutions: {},
            renderShell: (shellReq) => {
              const title = String((shellReq.envelope.settings as { title?: string } | undefined)?.title ?? '');
              const body = `<html><body><div id="pageContent" data-project="${projectId}" data-root="${String(shellReq.envelope.reference)}" data-title="${title}">workbench</div></body></html>`;
              return Promise.resolve(new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode(body));
                  controller.close();
                },
              }));
            },
          });

          return {
            workerCode: built,
            fetch: async (req: Request, bindings: Record<string, unknown>) => {
              const mergedEnv = { ...(built.env ?? {}), ...bindings } as never;
              const res = await handler.handle(req, mergedEnv, { base, descriptor });
              if (res.status !== 200) return res;
              const html = await res.text();
              const who = req.headers.get(IDENTITY_HEADER) ?? 'anon';
              const headers = new Headers(res.headers);
              headers.set('x-test-rendered-for', who);
              return new Response(html.replace('</body>', `<meta name="viewer" content="${who}"/></body>`), {
                status: res.status,
                headers,
              });
            },
          };
        })();
        isolates.set(name, running);
      }
      const target = running;
      return {
        getEntrypoint: (_entry, opts) => ({
          fetch: async (req: Request) => {
            const loaded = await target;
            const bindings = (opts?.props as { bindings?: Record<string, unknown> } | undefined)?.bindings ?? {};
            return loaded.fetch(req, bindings);
          },
        }),
      };
    },
  };

  const providers: readonly IStoreConnector[] = [
    { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: pubOrigin } },
    { name: 'priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: privOrigin } },
    { name: 'content', store: 'content', intent: 'read', connector: { transport: 'web', url: contentOrigin } },
  ];

  return {
    projectId,
    pubOrigin,
    providers,
    fetchImpl,
    loader,
    files,
    fetchCounts,
    requestedWorkerNames,
    evictIsolates: () => isolates.clear(),
    getWorkerFactoryCalls: () => workerFactoryCalls,
    getIsolateNames: () => [...isolates.keys()],
    removeArtifact: (id: string) => {
      files.delete(`${pubOrigin}${artifactPath(id)}`);
    },
    bumpContentRevision: async (title: string) => {
      manifestRev++;
      await seedVersion(editorVersion, String(epochSeq), title);
    },
    bumpCodeVersion: async (nextVer: string) => {
      editorVersion = nextVer;
      epochSeq++;
      manifestRev++;
      await seedVersion(nextVer, String(epochSeq));
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PM-0105 Workbench SSR warm reuse and isolation invariants', () => {
  const stubClosureLink = () => vi.spyOn(ClosureLinker.prototype, 'link').mockResolvedValue({
    holder: { getModule: () => undefined },
    app: { Component: () => null },
  });

  it('skips learnedModules loading and artifact re-fetches on warm GET /workbench even after ArtifactStore LRU eviction, while reloading cleanly when isolate is evicted', async () => {
    stubClosureLink();
    const fixture = await createWorkbenchSsrFixture({ learnedModuleCount: 24 });
    const gate = new FactoryGate(fixture.loader, fixture.pubOrigin, fixture.fetchImpl, fixture.providers, null, fixture.projectId, 10_000);
    const learnedSpy = vi.spyOn(LineRunner.prototype, 'learnedModules');
    const prepareSpy = vi.spyOn(LineCompositionCache.prototype, 'prepare');

    // Cold request triggers 409 recompose and composes grown isolate with learned prefab modules
    const coldRes = await gate.fetch(new Request('https://site.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    expect(coldRes.status).toBe(200);
    expect(coldRes.headers.get('cache-control')).toBe('private, no-store');
    const coldHtml = await coldRes.text();
    expect(coldHtml).toContain('id="pageContent"');
    expect(coldHtml).toContain('@mosetta/editor@0.0.177/page');
    expect(coldHtml).toContain('content="alice"');
    expect(fixture.getWorkerFactoryCalls()).toBe(2); // initial + recomposed
    expect(learnedSpy).toHaveBeenCalledTimes(1); // only during replayLearnedRefs

    const grownWorkerName = fixture.requestedWorkerNames[fixture.requestedWorkerNames.length - 1];
    expect(grownWorkerName).toContain('+rl:');

    // Reset counters and clear ArtifactStore LRU to simulate cache pressure from mixed traffic
    learnedSpy.mockClear();
    prepareSpy.mockClear();
    fixture.fetchCounts.clear();
    const internalStore = (gate as unknown as { lines: { store: { artifacts: { clear(): void } } } }).lines.store;

    for (let i = 0; i < 20; i++) {
      internalStore.artifacts.clear();
      const warmRes = await gate.fetch(new Request('https://site.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
      expect(warmRes.status).toBe(200);
      expect(warmRes.headers.get('cache-control')).toBe('private, no-store');
      expect(await warmRes.text()).toBe(coldHtml);
    }

    // Warm requests must reuse composition without invoking learnedModules or fetching any JS artifacts
    expect(learnedSpy).toHaveBeenCalledTimes(0);
    expect(prepareSpy).toHaveBeenCalledTimes(20);
    expect(fixture.getWorkerFactoryCalls()).toBe(2);
    expect([...fixture.fetchCounts.keys()]).toEqual(['/manifest.json']);
    expect(fixture.fetchCounts.get('/manifest.json')).toBe(20);

    // Worker Loader eviction triggers lazy reload of learned modules inside createWorkerCodeFactory
    fixture.evictIsolates();
    internalStore.artifacts.clear();
    const reloadedRes = await gate.fetch(new Request('https://site.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    expect(reloadedRes.status).toBe(200);
    expect(await reloadedRes.text()).toBe(coldHtml);
    expect(fixture.getWorkerFactoryCalls()).toBe(3);
    expect(learnedSpy).toHaveBeenCalledTimes(1);
  });

  it('invalidates cleanly on content revision bump and code version bump without serving stale HTML or stale isolate', async () => {
    stubClosureLink();
    const fixture = await createWorkbenchSsrFixture({ learnedModuleCount: 8 });
    // epochTtlMs=0 so code version bumps are picked up immediately via conditionalGet
    const gate = new FactoryGate(fixture.loader, fixture.pubOrigin, fixture.fetchImpl, fixture.providers, null, fixture.projectId, 0);

    const resV1 = await gate.fetch(new Request('https://site.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    expect(resV1.status).toBe(200);
    const htmlV1 = await resV1.text();
    expect(htmlV1).toContain('workbench-proj-a-0.0.177');
    const workerV1 = fixture.requestedWorkerNames[fixture.requestedWorkerNames.length - 1];

    // 1. Content revision bump (same code version): reuses warm isolate, immediately renders new content
    await fixture.bumpContentRevision('workbench-proj-a-rev2');
    const resRev2 = await gate.fetch(new Request('https://site.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    expect(resRev2.status).toBe(200);
    const htmlRev2 = await resRev2.text();
    expect(htmlRev2).toContain('workbench-proj-a-rev2');
    expect(htmlRev2).not.toContain('workbench-proj-a-0.0.177');
    expect(fixture.requestedWorkerNames[fixture.requestedWorkerNames.length - 1]).toBe(workerV1);

    // 2. Code release bump (0.0.177 -> 0.0.178): composes a new isolate with new epoch & modules
    await fixture.bumpCodeVersion('0.0.178');
    const resV2 = await gate.fetch(new Request('https://site.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    expect(resV2.status).toBe(200);
    const htmlV2 = await resV2.text();
    expect(htmlV2).toContain('@mosetta/editor@0.0.178/page');
    expect(htmlV2).toContain('workbench-proj-a-0.0.178');
    const workerV2 = fixture.requestedWorkerNames[fixture.requestedWorkerNames.length - 1];
    expect(workerV2).not.toBe(workerV1);
  });

  it('never caches private HTML across users, isolates projects, preserves access rules, and separates preview from live', async () => {
    stubClosureLink();
    const fixtureA = await createWorkbenchSsrFixture({ projectId: 'proj-a', learnedModuleCount: 6 });
    const fixtureB = await createWorkbenchSsrFixture({ projectId: 'proj-b', learnedModuleCount: 6 });
    const cachePuts: string[] = [];
    const spyCache: IResponseCache = {
      match: () => Promise.resolve(undefined),
      put: (req) => {
        cachePuts.push(req.url);
        return Promise.resolve();
      },
    };
    const gateA = new FactoryGate(fixtureA.loader, fixtureA.pubOrigin, fixtureA.fetchImpl, fixtureA.providers, spyCache, 'proj-a', 10_000);
    const gateB = new FactoryGate(fixtureB.loader, fixtureB.pubOrigin, fixtureB.fetchImpl, fixtureB.providers, spyCache, 'proj-b', 10_000);

    // User A vs User B on same project: private HTML is never shared/cached in edge cache
    const aliceRes = await gateA.fetch(new Request('https://a.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    const bobRes = await gateA.fetch(new Request('https://a.test/workbench', { headers: { [IDENTITY_HEADER]: 'bob' } }));
    expect(aliceRes.headers.get('cache-control')).toBe('private, no-store');
    expect(bobRes.headers.get('cache-control')).toBe('private, no-store');
    const aliceHtml = await aliceRes.text();
    const bobHtml = await bobRes.text();
    expect(aliceHtml).toContain('content="alice"');
    expect(aliceHtml).not.toContain('content="bob"');
    expect(bobHtml).toContain('content="bob"');
    expect(bobHtml).not.toContain('content="alice"');
    expect(cachePuts.filter((u) => u.includes('/workbench'))).toEqual([]);

    // Project B is completely isolated from Project A
    const projBRes = await gateB.fetch(new Request('https://b.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    expect(projBRes.status).toBe(200);
    const projBHtml = await projBRes.text();
    expect(projBHtml).toContain('data-project="proj-b"');
    expect(projBHtml).not.toContain('data-project="proj-a"');
    expect(fixtureA.getIsolateNames().every((n) => n.startsWith('prj:proj-a:'))).toBe(true);
    expect(fixtureB.getIsolateNames().every((n) => n.startsWith('prj:proj-b:'))).toBe(true);

    // Unauthorized draft preview without previewRead grant is rejected (access rules preserved)
    const token = buildPreviewToken('workbench', 'draft01');
    const unauthorizedPreview = await gateA.fetch(new Request(`https://a.test/workbench?previewToken=${token}`, {
      headers: { [IDENTITY_HEADER]: 'alice' },
    }));
    expect(unauthorizedPreview.status).toBe(404);
    await unauthorizedPreview.body?.cancel();

    // Authorized draft preview with previewRead grant renders draft on site-preview isolate without polluting live
    const previewStoreGrant = Object.assign(
      (grant: Parameters<typeof storeGrantFor>[0], req: Request, view: Parameters<typeof storeGrantFor>[2], assets?: Parameters<typeof storeGrantFor>[3]) => createStoreCapability(
        storeGrantFor(grant, req, view, assets, undefined, {
          isolationKey: 'preview:alice:draft01',
          reader: {
            fetch: async (managedReq: Request) => {
              const payload = (await managedReq.json()) as { key: string };
              return fixtureA.fetchImpl(`https://proj-a.content.test/${payload.key}`);
            },
          },
        }),
        fixtureA.fetchImpl,
      ),
      { viewKey: 'preview:alice:draft01' },
    );
    const previewRes = await gateA.fetch(
      new Request(`https://a.test/workbench?previewToken=${token}`, { headers: { [IDENTITY_HEADER]: 'alice' } }),
      undefined,
      previewStoreGrant,
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('cache-control')).toBe('private, no-store');
    const previewHtml = await previewRes.text();
    expect(previewHtml).toContain('workbench-proj-a-0.0.177-DRAFT');
    expect(fixtureA.getIsolateNames().some((n) => n.includes(':site-preview:'))).toBe(true);
    expect(cachePuts.filter((u) => u.includes('/workbench'))).toEqual([]);

    // Live request after preview still renders published version cleanly
    const liveAfterPreview = await gateA.fetch(new Request('https://a.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    expect(liveAfterPreview.status).toBe(200);
    const liveHtml = await liveAfterPreview.text();
    expect(liveHtml).toContain('workbench-proj-a-0.0.177');
    expect(liveHtml).not.toContain('-DRAFT');
  });

  it('preserves pinned catalog entries in SiteKnowledge.keptCatalog when a narrow ServerAction descriptor query runs in the same epoch', async () => {
    stubClosureLink();
    const fixture = await createWorkbenchSsrFixture({ learnedModuleCount: 4, pinnedOldVersion: '0.0.176' });
    const gate = new FactoryGate(fixture.loader, fixture.pubOrigin, fixture.fetchImpl, fixture.providers, null, fixture.projectId, 10_000);
    const knowledge = (gate as unknown as { knowledge: SiteKnowledge }).knowledge;

    // 1. Workbench request populates full catalog including pinned 0.0.176
    const wbRes = await gate.fetch(new Request('https://site.test/workbench', { headers: { [IDENTITY_HEADER]: 'alice' } }));
    expect(wbRes.status).toBe(200);
    await wbRes.text();
    expect(knowledge.keptCatalog(fixture.pubOrigin, '"idx-priv-1"+"idx-pub-1"')['@mosetta/editor@0.0.176/legacyPanel/component']).toBeDefined();

    expect(knowledge.keptCatalog(fixture.pubOrigin, 'another epoch')).toEqual({});
    // 2. Interleaved ServerAction queries only @mosetta/editor@0.0.177
    const actRes = await gate.fetch(new Request('https://site.test/api/server-action/@mosetta/editor@0.0.177/content/server/listPages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }));
    expect(actRes.status).toBe(200);
    await actRes.text();

    // 3. Pinned 0.0.176 entry must remain available in keptCatalog for the same epoch
    expect(knowledge.keptCatalog(fixture.pubOrigin, '"idx-priv-1"+"idx-pub-1"')['@mosetta/editor@0.0.176/legacyPanel/component']).toBeDefined();
  });

  it('handles missing learned artifact on lazy reload by dropping the stale composition entry cleanly', async () => {
    stubClosureLink();
    const fixture = await createWorkbenchSsrFixture({ learnedModuleCount: 4 });
    const gate = new FactoryGate(fixture.loader, fixture.pubOrigin, fixture.fetchImpl, fixture.providers, null, fixture.projectId, 10_000);

    const cold = await gate.fetch(new Request('https://site.test/workbench'));
    expect(cold.status).toBe(200);
    await cold.text();

    // Evict isolate + ArtifactStore LRU and remove one learned artifact
    fixture.evictIsolates();
    const internalStore = (gate as unknown as { lines: { store: { artifacts: { clear(): void } } } }).lines.store;
    internalStore.artifacts.clear();
    const id = '@mosetta/editor@0.0.177/wbChunk0/component';
    const path = fixture.pubOrigin + artifactPath(id);
    const original = fixture.files.get(path)!;
    const before = fixture.requestedWorkerNames.at(-1);
    fixture.removeArtifact(id);

    // A different bundle must never be registered under the original worker name.
    const reloaded = await gate.fetch(new Request('https://site.test/workbench'));
    expect(reloaded.status).toBe(502);
    expect(await reloaded.text()).toContain('Site modules changed');
    expect(fixture.requestedWorkerNames.at(-1)).toBe(before);
    fixture.evictIsolates();
    fixture.files.set(path, original);
    const recovered = await gate.fetch(new Request('https://site.test/workbench'));
    expect(recovered.status).toBe(200);
    expect(await recovered.text()).toContain('pageContent');
    expect(fixture.requestedWorkerNames.at(-1)).toBe(before);
  });
});
