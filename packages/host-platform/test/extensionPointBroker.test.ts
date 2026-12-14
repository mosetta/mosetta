import { describe, expect, it } from 'vitest';
import { EXTENSION_POINT_PATH } from '@mosetta/server-action/core';
import type { IDescribedAction } from '@mosetta/server-action/core';
import { MemoryRegistry } from '@mosetta/tenancy';
import { handleExtensionPointHttp, queryExtensionPoint } from '../src/host/extensionPointBroker';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import { projectCapabilityAdmissionOf } from '../src/host/projectCapabilityAdmission';
import { handlePaletteExtensions } from '../src/platform/paletteExtensionsHttp';
import { projectPalettePorts } from '../src/wiring/platformWiringPalettes';

function makeHostConfig(overrides: Partial<IHostConfig> = {}): IHostConfig {
  return {
    providers: [{ name: 'pub', store: 'public-code', intent: 'get', connector: { transport: 'web', url: 'https://code.example/' } }],
    providerOrigin: 'https://code.example/',
    publicOrigin: 'https://demo.mosetta.dev',
    sessionSecret: 'test-secret',
    authOrigin: null,
    people: new Map(),
    editPages: ['/workbench'],
    loader: null,
    translator: null,
    platformDomain: 'mosetta.dev',
    projectId: 'proj-1',
    ...overrides,
  };
}

function makeProviderOffers(count: number, extra: Partial<IDescribedAction> = {}) {
  return {
    modules: Array.from({ length: count }, (_, idx) => ({
      module: `@acme/p${String(idx).padStart(2, '0')}@1.0.0/badges/server`,
      actions: [
        {
          name: 'getBadges',
          description: `Badges from provider ${idx}`,
          input: {},
          capabilities: [],
          provides: ['mosetta.entity-badges'],
          ...extra,
        },
      ],
    })),
  };
}

describe('Data Extension Points batch broker (PM-0070)', () => {
  it('executes O(1) SQL queries for 2 vs 32 providers in a single HTTP batch request', async () => {
    const runWithProviders = async (providerCount: number): Promise<{ sqlReads: number; resultsCount: number }> => {
      let sqlReads = 0;
      let strongProject: Promise<{ id: string; subdomain: string; namespace: string; status: 'active'; ready: true; mode: 'shared'; storage: { bucket: null; prefix: string }; createdAt: string } | null> | null = null;
      const admit = projectCapabilityAdmissionOf(() => {
        if (!strongProject) {
          sqlReads += 1;
          strongProject = Promise.resolve({
            id: 'proj-1', subdomain: 'demo', namespace: 'demo', status: 'active', ready: true,
            mode: 'shared', storage: { bucket: null, prefix: '' }, createdAt: '2026-12-14T00:00:00Z',
          });
        }
        return strongProject;
      });
      const offers = makeProviderOffers(providerCount);
      const config = makeHostConfig({ actionCapabilityAdmission: admit });
      const invoke = (req: Request): Promise<Response> => {
        const path = new URL(req.url).pathname;
        if (path === '/api/server-action/') return Promise.resolve(Response.json(offers));
        return Promise.resolve(Response.json({ from: path }));
      };
      const response = await handleExtensionPointHttp({
        request: new Request(`https://demo.mosetta.dev${EXTENSION_POINT_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ point: 'mosetta.entity-badges', input: { ids: ['p1', 'p2'] } }),
        }),
        config,
        invoke,
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { results: unknown[] };
      return { sqlReads, resultsCount: body.results.length };
    };

    const two = await runWithProviders(2);
    const thirtyTwo = await runWithProviders(32);
    expect(two.resultsCount).toBe(2);
    expect(thirtyTwo.resultsCount).toBe(32);
    expect(two.sqlReads).toBe(1);
    expect(thirtyTwo.sqlReads).toBe(1);
  });

  it('isolates a timed-out provider and a failing provider while returning healthy providers', async () => {
    const offers = makeProviderOffers(3);
    const config = makeHostConfig();
    const invoke = async (req: Request): Promise<Response> => {
      const path = new URL(req.url).pathname;
      if (path === '/api/server-action/') return Response.json(offers);
      if (path.includes('@acme/p00')) return Response.json([{ id: 'p1', label: 'OK' }]);
      if (path.includes('@acme/p01')) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(Response.json('too-late')), 500);
        });
      }
      return Response.json({ error: { code: 'BOOM', message: 'provider crashed' } }, { status: 500 });
    };

    const res = await queryExtensionPoint({
      point: 'mosetta.entity-badges',
      input: { ids: ['p1'] },
      request: new Request(`https://demo.mosetta.dev${EXTENSION_POINT_PATH}`, { method: 'POST' }),
      config,
      invoke,
      timeoutMs: 40,
    });

    expect(res.results).toHaveLength(3);
    expect(res.results[0]).toEqual({ palette: '@acme/p00', action: 'getBadges', ok: true, data: [{ id: 'p1', label: 'OK' }] });
    expect(res.results[1]).toMatchObject({ palette: '@acme/p01', action: 'getBadges', ok: false, error: { code: 'PROVIDER_TIMEOUT' } });
    expect(res.results[2]).toEqual({
      palette: '@acme/p02',
      action: 'getBadges',
      ok: false,
      error: { code: 'BOOM', message: 'provider crashed' },
    });
  });

  it('enforces user ∩ palette permissions and instant revocation via disabledExtensions', async () => {
    const offers = {
      modules: [
        {
          module: '@acme/public@1.0.0/badges/server',
          actions: [{ name: 'pub', description: '', input: {}, capabilities: [], provides: ['mosetta.entity-badges'] }],
        },
        {
          module: '@acme/secret@1.0.0/badges/server',
          actions: [{
            name: 'priv',
            description: '',
            input: {},
            capabilities: [],
            provides: ['mosetta.entity-badges'],
            permission: { name: 'telemetry.read', target: 'project', title: 'Read', about: 'Read telemetry' },
          }],
        },
      ],
    };
    const invoke = (req: Request): Promise<Response> => {
      const path = new URL(req.url).pathname;
      if (path === '/api/server-action/') return Promise.resolve(Response.json(offers));
      return Promise.resolve(Response.json({ path }));
    };

    // Viewer lacks telemetry.read -> only @acme/public runs
    const viewerConfig = makeHostConfig({
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'u-viewer', via: 'oidc', login: 'viewer' },
          current: { projectId: 'proj-1', may: [{ projectId: 'proj-1', permission: 'content.read', scopeId: 'common' }], scopeIds: ['common'] },
        }),
      } as IHostConfig['identity'],
    });
    const viewerRes = await queryExtensionPoint({
      point: 'mosetta.entity-badges',
      input: {},
      request: new Request(`https://demo.mosetta.dev${EXTENSION_POINT_PATH}`, { method: 'POST' }),
      config: viewerConfig,
      invoke,
    });
    expect(viewerRes.results.map((r) => r.palette)).toEqual(['@acme/public']);

    // Owner has telemetry.read -> both run
    const ownerConfig = makeHostConfig({
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'u-owner', via: 'oidc', login: 'owner' },
          current: { projectId: 'proj-1', may: [{ projectId: 'proj-1', permission: '*', scopeId: '*' }], scopeIds: ['common'] },
        }),
      } as IHostConfig['identity'],
    });
    const ownerRes = await queryExtensionPoint({
      point: 'mosetta.entity-badges',
      input: {},
      request: new Request(`https://demo.mosetta.dev${EXTENSION_POINT_PATH}`, { method: 'POST' }),
      config: ownerConfig,
      invoke,
    });
    expect(ownerRes.results.map((r) => r.palette)).toEqual(['@acme/public', '@acme/secret']);

    // Disabling @acme/secret via disabledExtensions immediately removes it even for owner
    const revokedRes = await queryExtensionPoint({
      point: 'mosetta.entity-badges',
      input: {},
      request: new Request(`https://demo.mosetta.dev${EXTENSION_POINT_PATH}`, { method: 'POST' }),
      config: {
        ...ownerConfig,
        disabledExtensions: [{ palette: '@acme/secret', kind: 'point', name: 'mosetta.entity-badges' }],
      },
      invoke,
    });
    expect(revokedRes.results.map((r) => r.palette)).toEqual(['@acme/public']);
  });

  it('toggles palette extensions via HTTP endpoint and triggers immediate cache invalidation', async () => {
    const registry = new MemoryRegistry();
    const owner = await registry.signIn({ issuer: 'test', subject: 'sub-1', login: 'owner' });
    const created = await registry.create({ subdomain: 'shop', owner: { id: owner.id }, status: 'active', newcomerLimit: 3 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const invalidated: string[] = [];
    const catalogFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/index.json')) {
        return Promise.resolve(Response.json({ version: 1, palettes: { '@acme/ext': { latest: '1.0.0', versions: ['1.0.0'] } } }));
      }
      if (url.includes('/public/') && url.endsWith('@acme/ext@1.0.0/manifest.json')) {
        return Promise.resolve(Response.json({
          version: 1,
          pkg: '@acme/ext',
          release: '1.0.0',
          entities: [{ id: '@acme/ext@1.0.0/banner/component', extendsSlot: { target: 'workbench.home.banners', order: 5 } }],
        }));
      }
      if (url.includes('/private/') && url.endsWith('@acme/ext@1.0.0/manifest.json')) {
        return Promise.resolve(Response.json({
          version: 1,
          pkg: '@acme/ext',
          release: '1.0.0',
          entities: [{
            id: '@acme/ext@1.0.0/badges/server',
            offers: { actions: [{ name: 'badges', description: 'Entity badges', capabilities: [], provides: ['mosetta.entity-badges'] }], handlers: [] },
          }],
        }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    const providers = [
      { name: 'pub', store: 'public-code' as const, intent: 'get' as const, connector: { transport: 'web' as const, url: 'https://code.example/public/' } },
      { name: 'priv', store: 'private-code' as const, intent: 'get' as const, connector: { transport: 'web' as const, url: 'https://code.example/private/' } },
    ];
    const ports = projectPalettePorts(
      { registry, invalidatePublicProject: (sub) => invalidated.push(sub) },
      created.project,
      { providers, codeBase: 'https://code.example/public/', catalogFetch },
    );

    const getRes = await handlePaletteExtensions(
      new Request('https://shop.mosetta.dev/__mosetta__/distributions/extensions?palette=@acme/ext&version=1.0.0'),
      ports.paletteExtensions,
      true,
    );
    expect(getRes.status).toBe(200);
    const snap = await getRes.json() as { slots: { enabled: boolean }[]; points: { enabled: boolean }[] };
    expect(snap.slots[0]?.enabled).toBe(true);
    expect(snap.points[0]?.enabled).toBe(true);

    // Non-owner cannot PATCH
    const forbidden = await handlePaletteExtensions(
      new Request('https://shop.mosetta.dev/__mosetta__/distributions/extensions?palette=@acme/ext&version=1.0.0', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'slot', name: 'workbench.home.banners', enabled: false }),
      }),
      ports.paletteExtensions,
      false,
    );
    expect(forbidden.status).toBe(403);

    // Owner toggles slot off -> persists & invalidates project cache
    const patchRes = await handlePaletteExtensions(
      new Request('https://shop.mosetta.dev/__mosetta__/distributions/extensions?palette=@acme/ext&version=1.0.0', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'slot', name: 'workbench.home.banners', enabled: false }),
      }),
      ports.paletteExtensions,
      true,
    );
    expect(patchRes.status).toBe(200);
    const after = await patchRes.json() as { slots: { enabled: boolean }[] };
    expect(after.slots[0]?.enabled).toBe(false);
    expect(invalidated).toEqual(['shop']);
  });
});
