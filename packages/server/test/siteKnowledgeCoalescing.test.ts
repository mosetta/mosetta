import { describe, expect, it } from 'vitest';
import { StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SiteKnowledge } from '../src/factory/siteKnowledge';
import { FactoryGate } from '../src/FactoryGate';
import type { IWorkerLoader } from '../src/types';

const TEST_MANIFEST = {
  version: 1,
  revision: 3,
  generation: 'gen-3',
  config: {},
  icon: null,
  routes: [{ pattern: '/', name: 'home', rev: 1, blob: 'blobs/home.json' }],
  gone: [],
  prefabs: {},
  roots: { v: 1, pages: { home: { root: '@acme/app@1.0.0/main', refs: [] } }, prefabs: {} },
};

const TEST_INDEX = {
  version: 1,
  palettes: {
    '@acme/app': {
      latest: '1.0.0',
      versions: ['1.0.0'],
    },
    '@mosetta/editor': {
      latest: '0.0.1',
      versions: ['0.0.1'],
    },
  },
};

const ACME_MANIFEST = {
  version: 1,
  pkg: '@acme/app',
  release: '1.0.0',
  entities: [
    {
      id: '@acme/app@1.0.0/main/component',
      reference: { namespace: '@acme/app', name: 'main', version: '1.0.0', type: 'component' },
      file: '@acme/app@1.0.0/main.js',
    },
  ],
};

const EDITOR_MANIFEST = {
  version: 1,
  pkg: '@mosetta/editor',
  release: '0.0.1',
  entities: [
    {
      id: '@mosetta/editor@0.0.1/content/server',
      reference: { namespace: '@mosetta/editor', name: 'content', version: '0.0.1', type: 'server' },
      file: '@mosetta/editor@0.0.1/content.server.js',
      actions: ['listPages', 'paletteRoles', 'blockAware'],
      offers: {
        actions: [
          { name: 'paletteRoles', description: '', input: {}, capabilities: [] },
          { name: 'listPages', description: '', input: {}, capabilities: ['content.read'] },
          { name: 'blockAware', description: '', input: {}, capabilities: ['block.settings'] },
        ],
        handlers: [],
      },
    },
  ],
};

function makeDelayedStoreFetch(delayMs = 30) {
  const counts = new Map<string, number>();
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const key = url.pathname;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (key.endsWith('/manifest.json') && key.includes('/content/')) {
      return Response.json(TEST_MANIFEST, { headers: { etag: '"m-3"' } });
    }
    if (key.endsWith('/index.json')) {
      return Response.json(TEST_INDEX, { headers: { etag: '"idx-1"' } });
    }
    if (key.endsWith('/@acme/app@1.0.0/manifest.json')) {
      return Response.json(ACME_MANIFEST, { headers: { etag: '"acme-1"' } });
    }
    if (key.endsWith('/@mosetta/editor@0.0.1/manifest.json')) {
      return Response.json(EDITOR_MANIFEST, { headers: { etag: '"ed-1"' } });
    }
    return new Response(null, { status: 404 });
  };
  return { fetchImpl, counts };
}

const REGISTRY: readonly IStoreConnector[] = [
  { name: 'primary', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/public/' } },
  { name: 'primary', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/private/' } },
  { name: 'primary', store: 'content', intent: 'read', connector: { transport: 'web', url: 'https://code.test/content/' } },
];

describe('SiteKnowledge in-flight coalescing and descriptor caching', () => {
  it('coalesces 10 parallel tileGenerationFor, siteManifestFor, and tileDescriptorFor calls into 1 upstream fetch each', async () => {
    const { fetchImpl, counts } = makeDelayedStoreFetch(30);
    const manager = new StoreConnectors(REGISTRY, fetchImpl);
    const knowledge = new SiteKnowledge(0);

    // 10 parallel epoch checks -> 1 fetch per code store
    const epochs = await Promise.all(Array.from({ length: 10 }, () => knowledge.tileGenerationFor(manager, ['host'])));
    expect(new Set(epochs).size).toBe(1);
    expect(counts.get('/public/index.json')).toBe(1);
    expect(counts.get('/private/index.json')).toBe(1);

    // 10 parallel manifest reads -> 1 upstream manifest fetch
    const manifests = await Promise.all(
      Array.from({ length: 10 }, () => knowledge.siteManifestFor({ manager, selector: 'https://code.test/', useConditional: true })),
    );
    expect(manifests.every((m) => m.generation === '"m-3"')).toBe(true);
    expect(counts.get('/content/manifest.json')).toBe(1);

    // 10 parallel descriptor merges for the same epoch/versions -> 1 catalog merge
    counts.clear();
    const editorNeed = new Map([['@mosetta/editor', new Set(['0.0.1'])]]);
    const descriptors = await Promise.all(
      Array.from({ length: 10 }, () => knowledge.tileDescriptorFor({
        manager,
        registry: REGISTRY,
        selector: 'https://code.test/',
        epoch: epochs[0],
        neededVersions: editorNeed,
      })),
    );
    expect(descriptors.every((d) => d !== null)).toBe(true);
    expect(counts.get('/public/index.json')).toBe(1);
    expect(counts.get('/private/index.json')).toBe(1);

    // Interleaved descriptor queries with different neededVersions do NOT evict each other
    const appNeed = new Map([['@acme/app', new Set(['1.0.0'])]]);
    await knowledge.tileDescriptorFor({
      manager,
      registry: REGISTRY,
      selector: 'https://code.test/',
      epoch: epochs[0],
      neededVersions: appNeed,
    });
    counts.clear();
    await knowledge.tileDescriptorFor({
      manager,
      registry: REGISTRY,
      selector: 'https://code.test/',
      epoch: epochs[0],
      neededVersions: editorNeed,
    });
    await knowledge.tileDescriptorFor({
      manager,
      registry: REGISTRY,
      selector: 'https://code.test/',
      epoch: epochs[0],
      neededVersions: appNeed,
    });
    expect(counts.size).toBe(0);
  });

  it('skips siteManifestFor (generation) and BlockReader on ServerAction requests without block.settings even when x-mosetta-block-origin is sent, and reads them when block.settings is declared', async () => {
    const { fetchImpl, counts } = makeDelayedStoreFetch(5);
    const noopCache = { match: () => Promise.resolve(undefined), put: () => Promise.resolve() };
    const seenTargets: { actionName?: string | null; capabilities?: readonly string[] }[] = [];
    const stubLoader: IWorkerLoader = {
      get: () => ({
        getEntrypoint: () => ({
          fetch: () => Promise.resolve(Response.json({ ok: true, palettes: [] })),
        }),
      }),
    };
    const gate = new FactoryGate(stubLoader, 'https://code.test/', fetchImpl, REGISTRY, noopCache, 'site', 10_000);

    // 1. Action declaring capabilities: [] skips manifest & BlockReader even if x-mosetta-block-origin is sent
    const res1 = await gate.fetch(
      new Request('https://site.test/api/server-action/@mosetta/editor@0.0.1/content/server/paletteRoles', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mosetta-block-origin': 'page=home&node=n1' },
        body: '{}',
      }),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      (req, target) => {
        seenTargets.push({ actionName: target.actionName, capabilities: target.capabilities });
        return Promise.resolve({ request: req, callerOutbound: null });
      },
    );
    expect(res1.status).not.toBe(500);
    expect(counts.get('/content/manifest.json') ?? 0).toBe(0);
    expect(seenTargets[0]).toEqual({ actionName: 'paletteRoles', capabilities: [] });

    // 2. Action declaring capabilities: ['block.settings'] with x-mosetta-block-origin DOES read manifest & BlockReader
    const res2 = await gate.fetch(
      new Request('https://site.test/api/server-action/@mosetta/editor@0.0.1/content/server/blockAware', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mosetta-block-origin': 'page=home&node=n1' },
        body: '{}',
      }),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      (req, target) => {
        seenTargets.push({ actionName: target.actionName, capabilities: target.capabilities });
        return Promise.resolve({ request: req, callerOutbound: null });
      },
    );
    expect(res2.status).not.toBe(500);
    expect(counts.get('/content/manifest.json') ?? 0).toBe(1);
    expect(seenTargets[1]).toEqual({ actionName: 'blockAware', capabilities: ['block.settings'] });
  });
});
