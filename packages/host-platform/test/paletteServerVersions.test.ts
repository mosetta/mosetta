import { describe, expect, it, vi } from 'vitest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { RETIRED_VERSIONS_HEADER } from '@mosetta/server/factoryGate';
import type { IStoreConnector } from '@mosetta/stores';
import { MemoryRegistry } from '@mosetta/tenancy';
import { stripHostRouting } from '../src/host/gateKeeper';
import { withRetiredVersions } from '../src/host/hostHeaders';
import { computeLegacyServerVersions, readPaletteServerVersions } from '../src/palettes/paletteServerVersions';
import { handlePaletteServerVersions, PALETTE_SERVER_VERSIONS_PATH } from '../src/platform/paletteServerVersionsHttp';
import { serveApi } from '../src/platform/apiHost';
import type { IApiHost } from '../src/platform/apiConfig';
import { projectPalettePorts } from '../src/wiring/platformWiringPalettes';

const PKG = '@acme/shop';

function manifestWithPages(count: number): ISiteManifest {
  const routes = [];
  const pages: Record<string, { root: string; refs: string[]; endpoint?: { pattern: string; kind: 'action'; module: string; action: string } }> = {};
  for (let i = 0; i < count; i += 1) {
    const name = `page${i}`;
    routes.push({ pattern: `/p/${i}`, name, rev: 1, blob: `blobs/${String(i).padStart(64, '0')}.json` });
    pages[name] = { root: `${PKG}@0.0.1/card/component`, refs: [`${PKG}@0.0.1/card/component`] };
  }
  routes.push({ pattern: '/api/checkout', name: 'checkoutApi', rev: 1, blob: `blobs/${'f'.repeat(64)}.json`, endpoint: 'action' as const });
  pages.checkoutApi = {
    root: `${PKG}@0.0.1/card/component`,
    refs: [],
    endpoint: { pattern: '/api/checkout', kind: 'action', module: `${PKG}@0.0.1/cart/server`, action: 'pay' },
  };
  return {
    version: 1,
    revision: 1,
    generation: 'g1',
    config: {},
    icon: null,
    routes,
    gone: [],
    prefabs: {
      promoBanner: { rev: 1, blob: `blobs/${'a'.repeat(64)}.json` },
    },
    roots: {
      v: 1,
      pages,
      prefabs: { promoBanner: { refs: [`${PKG}@0.0.1/banner/component`] } },
    },
  };
}

describe('PM-0089 host headers, O(1) server-versions summary, and API routes', () => {
  it('always strips client-supplied x-mosetta-retired-versions in hostHeaders and stripHostRouting', () => {
    const spoofed = new Request('https://acme.mosetta.dev/api/server-action/@acme/shop@0.0.1/cart/server/add', {
      method: 'POST',
      headers: { [RETIRED_VERSIONS_HEADER]: '@acme/shop@0.0.1' },
    });

    expect(stripHostRouting(spoofed).headers.get(RETIRED_VERSIONS_HEADER)).toBeNull();
    expect(withRetiredVersions(spoofed, []).headers.get(RETIRED_VERSIONS_HEADER)).toBeNull();
    expect(withRetiredVersions(spoofed, ['@acme/shop@0.0.2']).headers.get(RETIRED_VERSIONS_HEADER)).toBe('@acme/shop@0.0.2');
  });

  it('computes legacy server versions in O(1) store reads regardless of page count (1 vs 40 pages)', async () => {
    const runWithPages = async (pageCount: number) => {
      let manifestFetches = 0;
      const manifest = manifestWithPages(pageCount);
      const providers: IStoreConnector[] = [
        { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/pub/' } },
        { name: 'priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/priv/' } },
        { name: 'content', store: 'content', intent: 'read', connector: { transport: 'web', url: 'https://content.test/' } },
      ];
      const fetchImpl: typeof fetch = vi.fn((input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === 'https://content.test/manifest.json') {
          manifestFetches += 1;
          return Promise.resolve(Response.json(manifest));
        }
        if (url === 'https://code.test/pub/index.json') {
          return Promise.resolve(Response.json({ version: 1, palettes: { [PKG]: { latest: '0.0.2', versions: ['0.0.1', '0.0.2'] } } }));
        }
        if (url === `https://code.test/priv/${PKG}@0.0.2/manifest.json`) {
          return Promise.resolve(Response.json({
            version: 1,
            pkg: PKG,
            release: '0.0.2',
            entities: [{ id: `${PKG}@0.0.2/cart/server`, assets: [], dependencies: [] }],
          }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      });
      const summary = await readPaletteServerVersions({
        providers,
        project: { retiredPaletteVersions: [`${PKG}@0.0.1`] },
        palette: PKG,
        fetchImpl,
      });
      return { summary, manifestFetches, totalFetches: (fetchImpl as ReturnType<typeof vi.fn>).mock.calls.length };
    };

    const one = await runWithPages(1);
    const forty = await runWithPages(40);
    expect(one.manifestFetches).toBe(1);
    expect(forty.manifestFetches).toBe(1);
    expect(one.totalFetches).toBe(forty.totalFetches);
    expect(forty.summary).toMatchObject({
      palette: PKG,
      activeVersion: '0.0.2',
      hasServerActions: true,
      external: false,
    });
    expect(forty.summary?.legacyVersions).toHaveLength(1);
    expect(forty.summary?.legacyVersions[0].pages).toHaveLength(40);
    expect(forty.summary?.legacyVersions[0].endpoints).toEqual([{ name: 'checkoutApi', path: '/api/checkout' }]);
    expect(forty.summary?.legacyVersions[0].prefabs).toEqual([{ id: 'promoBanner', name: 'promoBanner' }]);
    expect(forty.summary?.legacyVersions[0].retired).toBe(true);
  });

  it('keeps external HTTPS palettes pinned (PM-0009): external=true, legacyVersions=[], and refuses retiring pin', async () => {
    const manifest = manifestWithPages(2);
    const legacy = computeLegacyServerVersions({
      palette: PKG,
      activeVersion: '0.0.2',
      external: true,
      hasServerActions: true,
      manifest,
      retiredPaletteVersions: [],
    });
    expect(legacy).toEqual([]);

    const here = {
      read: () => Promise.resolve({
        palette: PKG,
        source: 'ext/h1',
        external: true,
        activeVersion: '0.0.2',
        hasServerActions: true,
        legacyVersions: [],
      }),
      retired: () => [],
      setRetired: vi.fn().mockResolvedValue(true),
    };
    const res = await handlePaletteServerVersions(
      new Request(`https://site.test${PALETTE_SERVER_VERSIONS_PATH}?palette=${encodeURIComponent(PKG)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '0.0.1' }),
      }),
      here,
      true,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'EXTERNAL_PALETTE_PINNED' } });
    expect(here.setRetired).not.toHaveBeenCalled();
  });

  it('handles Retire now, refuses retiring active latest, handles Restore, enforces owner/palettes.manage, and invalidates project cache', async () => {
    const registry = new MemoryRegistry();
    const owner = await registry.signIn({ issuer: 'test', subject: 'owner-1', login: 'owner' });
    await registry.setProjectLimit(owner, 1);
    const created = await registry.create({ subdomain: 'acme', owner, status: 'active' });
    if (!created.ok) throw new Error(created.message);

    const invalidated: string[] = [];
    const providers: IStoreConnector[] = [
      { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/pub/' } },
      { name: 'priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/priv/' } },
      { name: 'content', store: 'content', intent: 'read', connector: { transport: 'web', url: 'https://content.test/' } },
    ];
    const manifest = manifestWithPages(1);
    const catalogFetch: typeof fetch = vi.fn((input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === 'https://content.test/manifest.json') return Promise.resolve(Response.json(manifest));
      if (url === 'https://code.test/pub/index.json') {
        return Promise.resolve(Response.json({ version: 1, palettes: { [PKG]: { latest: '0.0.2', versions: ['0.0.1', '0.0.2'] } } }));
      }
      if (url === `https://code.test/priv/${PKG}@0.0.2/manifest.json`) {
        return Promise.resolve(Response.json({ version: 1, pkg: PKG, release: '0.0.2', entities: [{ id: `${PKG}@0.0.2/cart/server`, assets: [], dependencies: [] }] }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const ports = () => projectPalettePorts(
      { registry, invalidatePublicProject: (sub) => invalidated.push(sub) },
      { ...created.project, retiredPaletteVersions: [] },
      { providers, codeBase: 'https://code.test/pub/', catalogFetch },
    );

    // Non-owner cannot retire
    const forbidden = await handlePaletteServerVersions(
      new Request(`https://acme.test${PALETTE_SERVER_VERSIONS_PATH}?palette=${encodeURIComponent(PKG)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '0.0.1' }),
      }),
      ports().paletteServerVersions,
      false,
    );
    expect(forbidden.status).toBe(403);

    // Cannot retire active latest version
    const activeRefused = await handlePaletteServerVersions(
      new Request(`https://acme.test${PALETTE_SERVER_VERSIONS_PATH}?palette=${encodeURIComponent(PKG)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '0.0.2' }),
      }),
      ports().paletteServerVersions,
      true,
    );
    expect(activeRefused.status).toBe(400);
    expect(await activeRefused.json()).toMatchObject({ error: { code: 'CANNOT_RETIRE_ACTIVE_VERSION' } });

    // Retire 0.0.1 succeeds and invalidates cache
    const retired = await handlePaletteServerVersions(
      new Request(`https://acme.test${PALETTE_SERVER_VERSIONS_PATH}?palette=${encodeURIComponent(PKG)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '0.0.1' }),
      }),
      ports().paletteServerVersions,
      true,
    );
    expect(retired.status).toBe(200);
    expect((await retired.json() as { legacyVersions: { retired: boolean }[] }).legacyVersions[0].retired).toBe(true);
    expect((await registry.byId(created.project.id))?.retiredPaletteVersions).toEqual([`${PKG}@0.0.1`]);
    expect(invalidated).toEqual(['acme']);

    // Restore 0.0.1 via /v1/projects/:id/palettes/:pkg/retired-versions/:version REST API
    const host: IApiHost = {
      identity: {
        person: () => Promise.resolve({ id: owner.id, via: 'test', login: 'owner' }),
        caller: () => Promise.resolve({
          person: { id: owner.id, via: 'test', login: 'owner' },
          kind: 'session',
          sessionId: 's1',
          tokenId: 't1',
          through: [],
          current: { projectId: created.project.id, scopeIds: ['common'], may: [{ projectId: created.project.id, permission: '*', scopeId: '*' }] },
        }),
        sites: () => Promise.resolve([]),
        forward: (_req, fn) => fn(_req),
      },
      registry,
      cabinetProjectId: null,
      targets: new Map(),
      fullIdOf: () => Promise.resolve(null),
      captureTarget: () => Promise.resolve(),
      run: () => Promise.resolve(new Response(null, { status: 404 })),
      projectServerVersions: (project) => projectPalettePorts(
        { registry, invalidatePublicProject: (sub) => invalidated.push(sub) },
        project,
        { providers, codeBase: 'https://code.test/pub/', catalogFetch },
      ).paletteServerVersions,
    };

    const getApi = await serveApi(
      new Request(`https://api.test/v1/projects/${created.project.id}/palettes/${encodeURIComponent(PKG)}/server-versions`),
      host,
    );
    expect(getApi.status).toBe(200);
    expect((await getApi.json() as { legacyVersions: { retired: boolean }[] }).legacyVersions[0].retired).toBe(true);

    const restoreApi = await serveApi(
      new Request(`https://api.test/v1/projects/${created.project.id}/palettes/${encodeURIComponent(PKG)}/retired-versions/0.0.1`, {
        method: 'DELETE',
      }),
      host,
    );
    expect(restoreApi.status).toBe(200);
    expect((await restoreApi.json() as { legacyVersions: { retired: boolean }[] }).legacyVersions[0].retired).toBe(false);
    expect((await registry.byId(created.project.id))?.retiredPaletteVersions).toEqual([]);
    expect(invalidated).toEqual(['acme', 'acme']);
  });
});
