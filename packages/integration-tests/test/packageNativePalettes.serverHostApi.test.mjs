import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseMosettaManifest } from '@mosetta/core/internal';
import { formatBlueprintRef, formatDepId, formatDistributionId, formatTileId } from '@mosetta/runtime/naming';
import {
  LEGACY_DOCS_SITE,
  LEGACY_MANIFEST_NAME,
  LEGACY_MODULES_DIR,
  LEGACY_NS_MARKER,
  LEGACY_NS_RE,
  MOSETTA_CLOUD_ROOT,
  MOSETTA_ROOT,
} from './helpers/packageNativePalettesHarness.mjs';

async function importServerClosure() {
  return import('../../server/src/router/closure.ts');
}

async function importServerClosureLinker() {
  return import('../../server/src/ssr/closureLinker.ts');
}

async function importServerVersionAlignment() {
  return import('../../server/src/versionAlignment.ts');
}

async function importServerPreviewOverride() {
  return import('@mosetta/server/previewOverride');
}

async function importServerBlockReader() {
  return import('../../server/src/blockReader.ts');
}

async function importServerSiteEndpoints() {
  return import('../../server/src/siteEndpoints.ts');
}

async function importServerSiteComposition() {
  return import('../../server/src/siteComposition.ts');
}

async function importServerScriptEntries() {
  return import('../../server/src/scriptEntries.ts');
}

async function importServerBoundaryHeaders() {
  return import('../../server/src/factory/boundaryHeaders.ts');
}

async function importServerSecrets() {
  return import('@mosetta/server/secrets');
}

async function importServerActionCore() {
  return import('@mosetta/server-action/core');
}

async function importServerActionMcp() {
  return import('@mosetta/server-action/mcp');
}

async function importContentPermissionCatalogue() {
  return import('../../content/src/permissionCatalogue.ts');
}

async function importContentUnits() {
  return import('@mosetta/content/units');
}

async function importContentEndpoints() {
  return import('@mosetta/content/endpoints');
}

async function importContentPageEdits() {
  return import('@mosetta/content/pageEdits');
}

async function importContentVersions() {
  return import('@mosetta/content/versions');
}

async function importIdentityPolicy() {
  return import('../../identity/src/authorization/policy.ts');
}

async function importSettingsCheck() {
  return import('../../settings/src/check.ts');
}

async function importTenancy() {
  return import('../../tenancy/src/tenancy.ts');
}

async function importHostApi() {
  return import('../../host-platform/src/platform/apiHost.ts');
}

async function importHostPaletteRelease() {
  return import('../../host-platform/src/palettes/paletteRelease.ts');
}

async function importHostPlatformTemplate() {
  return import('../../host-platform/src/authorities/platform/platformTemplate.ts');
}

async function importHostExecution() {
  return import('../../host-platform/src/host/hostExecution.ts');
}

async function importHostWiringConfig() {
  return import('../../host-platform/src/wiring/platformWiringConfig.ts');
}

async function importHostWiringAuthorities() {
  return import('../../host-platform/src/wiring/platformWiringAuthorities.ts');
}

async function importServicesCodec() {
  return import('../../services/src/protocolCodec.ts');
}

async function importServicesInvocation() {
  return import('../../services/src/publisherServiceInvocation.ts');
}

async function importEditorEmbedded() {
  return import('../../editor/src/embedded/embeddedRuntime.ts');
}

async function importEditorRoleRoutes() {
  return import('../../editor/tiles/content/roleRoutes.ts');
}

async function importEditorApiClient() {
  return import('../../editor/tiles/content/apiClient.ts');
}

async function importEditorBlockDrafts() {
  return import('../../editor/tiles/canvas/blockDrafts.ts');
}

async function importEditorPaletteServerClient() {
  return import('../../editor/tiles/content/paletteServerClient.ts');
}

async function importMcp() {
  return import('../../mcp/src/mcp.ts');
}

async function importTelemetrySchema() {
  return import('../../telemetry/src/schemaCatalog.ts');
}

async function importVpsProviders() {
  return import('../../vps/src/vpsProviders.ts');
}

async function importVpsLoopback() {
  return import('../../vps/src/vpsInternalLoopback.ts');
}

function makeTestSealerKeyB64() {
  return Buffer.alloc(32, 7).toString('base64');
}

function makeMockSourceStore(entries = new Map()) {
  let seq = 0;
  return {
    get: async (key) => {
      const entry = entries.get(key);
      if (!entry) return new Response('Not Found', { status: 404 });
      return new Response(entry.body, {
        status: 200,
        headers: { 'content-type': entry.contentType, etag: entry.etag },
      });
    },
    put: async (key, body, meta) => {
      const existing = entries.get(key);
      if (meta?.ifNoneMatch === '*' && existing) return new Response(null, { status: 412 });
      if (meta?.ifMatch && (!existing || existing.etag !== meta.ifMatch)) return new Response(null, { status: 412 });
      seq += 1;
      const etag = `"etag-${seq}"`;
      entries.set(key, { body, contentType: meta?.contentType ?? 'application/octet-stream', etag });
      return new Response(null, { status: 200, headers: { etag } });
    },
    finish: async () => {},
    abandon: async () => {},
  };
}

function makeMockApiHost(registry, { project = 'shop-site', brand = '@acme/shop', apiPaletteProject } = {}) {
  const sourceStores = new Map();
  return {
    identity: {
      person: async () => ({ id: 'u_1', via: 'github', login: 'alice', email: 'alice@example.test' }),
      caller: async (projectId) => ({
        proof: {
          kind: 'user',
          personId: 'u_1',
          sessionId: 's_1',
          tokenId: 't_1',
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          via: ['bearer'],
        },
        person: { id: 'u_1', via: 'github', login: 'alice' },
        current: {
          kind: 'user',
          personId: 'u_1',
          sessionId: 's_1',
          tokenId: 't_1',
          projectId,
          scopeIds: ['*'],
          cacheable: true,
          expiresAtMs: Date.now() + 3600_000,
          may: [
            { projectId, permission: 'code.edit', scopeId: '*' },
            { projectId, permission: 'code.release', scopeId: '*' },
          ],
        },
      }),
    },
    registry,
    cabinetProjectId: null,
    targets: new Map(),
    fullIdOf: async (mod) => (mod === 'code' ? '@mosetta/api@0.0.1/code/server' : null),
    captureTarget: async () => {},
    run: async (request, code) => {
      if (code?.action === 'draft') {
        return new Response(JSON.stringify({
          ok: true,
          draft: { id: 'pr-1', channel: 'pr-1', revision: 1, version: '1.0.0', blocks: [] },
          url: request.url,
          palette: code.target.palette ?? brand,
          action: 'draft',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        ok: true,
        url: request.url,
        palette: code?.target.palette ?? brand,
        action: code?.action ?? null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    build: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    paletteTarget: async (b, requestedProject) => {
      const hint = requestedProject ?? project;
      const resolved = apiPaletteProject
        ? await apiPaletteProject(registry, b, hint)
        : (await registry.byNamespace(hint)) ?? (await registry.bySubdomain(hint));
      if (!resolved) return null;
      return {
        name: `palettes/${b}`,
        palette: b,
        project: resolved.namespace,
        providers: [],
        requireClean: false,
      };
    },
    ensurePalette: async (b, _permission, options) => {
      const hint = options?.project ?? project;
      const proj = (await registry.byNamespace(hint)) ?? (await registry.bySubdomain(hint));
      if (!proj) return { ok: false, code: 'PROJECT_NOT_FOUND', message: `project "${hint}" not found` };
      const res = await registry.ensurePalette(proj.id, b, options?.paletteId);
      if (!res.ok) return { ok: false, code: res.code, message: res.message };
      return { ok: true, paletteId: res.palette.id, synced: res.synced };
    },
    sourcesOf: async (target) => {
      let entries = sourceStores.get(target.name);
      if (!entries) {
        entries = new Map();
        sourceStores.set(target.name, entries);
      }
      return makeMockSourceStore(entries);
    },
    lookLink: async (b, override) => `https://${project}.example.test/?previewOverride=${encodeURIComponent(override)}&palette=${encodeURIComponent(b)}`,
  };
}

function makeMockCodeReach({ brand = '@acme/shop', siteSubdomain = 'shop', calledUrls = [] } = {}) {
  return {
    projectsDomain: 'projects.example.test',
    registry: 'https://registry.npmjs.org',
    sitesOf: async () => [
      {
        project: {
          id: 'proj_1',
          subdomain: siteSubdomain,
          namespace: brand,
          status: 'active',
          ready: true,
          mode: 'shared',
        },
        grants: [{ roleId: 'owner' }],
      },
    ],
    api: async (req) => {
      if (req.url.includes('/sources')) {
        return new Response(
          JSON.stringify({
            snapshot: 1,
            files: { 'package.json': JSON.stringify({ name: brand, version: '1.0.0' }) },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (req.url.includes('/draft')) {
        return new Response(
          JSON.stringify({
            ok: true,
            draft: { id: 'pr-1', channel: 'pr-1', revision: 1, version: '1.0.0', blocks: [] },
            look: `https://${siteSubdomain}.example.test`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    site: async (req) => {
      calledUrls.push(req.url);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
}

function makeSampleServicePlan(brand = '@acme/billing') {
  return {
    consumerOrigin: 'https://consumer.example.test',
    consumerProjectId: 'proj_consumer',
    publisherOrigin: 'https://publisher.example.test',
    brand,
    version: '1.0.0',
    installation: 'ins_0123456789abcdef0123456789abcdef',
    grant: ['@previews', '@code', `${brand}/pay`],
    block: null,
  };
}

function makeSampleServicePorts(brand = '@acme/billing') {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  return {
    installations: {
      byId: async (id) => ({
        id,
        status: 'active',
        consumer: 'https://consumer.example.test',
        brand,
        version: '1.0.0',
        grant: ['@previews', '@code', `${brand}/pay`],
      }),
    },
    connection: async () => ({
      brand,
      publisher: 'https://publisher.example.test',
      installation: 'ins_0123456789abcdef0123456789abcdef',
      key: 'msi_ins_0123456789abcdef0123456789abcdef.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      version: '1.0.0',
      grant: ['@previews', '@code', `${brand}/pay`],
      at: new Date().toISOString(),
      by: 'u_1',
    }),
    caller: async () => ({
      proof: { kind: 'delegated', personId: 'u_1', sessionId: 's_1', tokenId: 't_1', expiresAt: futureExp, via: ['service'] },
      person: { id: 'u_1', via: 'github', login: 'alice' },
      current: {
        kind: 'delegated',
        personId: 'u_1',
        sessionId: 's_1',
        tokenId: 't_1',
        projectId: 'proj_consumer',
        scopeIds: ['*'],
        cacheable: true,
        expiresAtMs: futureExp * 1000,
        may: [{ projectId: 'proj_consumer', permission: 'code.edit', scopeId: '*' }],
      },
    }),
    callback: async () => ({ fetch: async () => new Response('ok', { status: 200 }) }),
    code: async () => ({ projectId: 'proj_consumer', api: 'https://api.example.test', palette: '@acme/shop' }),
  };
}

describe('Feature 6: Server SSR closure, alignment, routes, boundaries & secrets', () => {
  describe('Tier 1: Canonical paths, version alignment, routes, overrides, boundaries & secrets', () => {
    it('computes SSR closure and canonical artifact paths with deps/ exclusion', async () => {
      const { artifactPath, collectSsrRefs, isCssEntityId, isRuntimeSubstitutedId, resolveClosure, ssrFullIdOf } = await importServerClosure();
      const { linkIdsOf } = await importServerClosureLinker();

      const btnId = formatTileId({ pkg: '@acme/shop', version: '1.2.0', tile: 'forms/button', facet: 'component' });
      const jsxDep = formatDepId('react/jsx-runtime', '19.2.0');
      const uiDep = formatDepId('@mosetta/ui', '0.1.0');
      const cssDep = formatDepId('theme/reset.css', '1.0.0');

      expect(artifactPath(btnId)).toBe('@acme/shop@1.2.0/forms/button/button.component.js');
      expect(artifactPath(btnId)).not.toContain(`${LEGACY_MODULES_DIR}/`);
      expect(ssrFullIdOf(btnId)).toBe('@acme/shop@1.2.0/forms/button/ssr');
      expect(ssrFullIdOf('@acme/shop@1.2.0/forms/button')).toBe('@acme/shop@1.2.0/forms/button/ssr');
      expect(isCssEntityId(cssDep)).toBe(true);
      expect(isRuntimeSubstitutedId(jsxDep)).toBe(true);

      const graph = {
        [btnId]: [jsxDep, uiDep, cssDep],
        [uiDep]: [],
      };
      const refs = collectSsrRefs({ ssr: true, reference: btnId, children: [] });
      expect(resolveClosure(refs, graph)).toContain(uiDep);

      const linked = linkIdsOf({
        doc: { ssr: true, reference: btnId, children: [] },
        catalog: {},
        graph,
      });
      expect(linked).toContain(btnId);
      expect(linked).toContain(uiDep);
      expect(linked).not.toContain(jsxDep);
      expect(linked).not.toContain(cssDep);
    });

    it('aligns page internal tools and resolves DEFAULT_SHARED @mosetta/* singletons to highest version', async () => {
      const { alignPage, resolveRule } = await importServerVersionAlignment();

      const diOld = formatDepId('@mosetta/di', '0.0.40');
      const diNew = formatDepId('@mosetta/di', '0.0.44');
      const rootOld = formatTileId({ pkg: '@mosetta/editor', version: '0.0.95', tile: 'root', facet: 'component' });
      const rootNew = formatTileId({ pkg: '@mosetta/editor', version: '0.0.96', tile: 'root', facet: 'component' });
      const distNew = formatDistributionId('@mosetta/editor', '0.0.96');
      const btnId = formatTileId({ pkg: '@acme/shop', version: '1.0.0', tile: 'button', facet: 'component' });

      const rule = resolveRule(undefined, [diOld, diNew]);
      expect(rule.remap.get(diOld)).toBe(diNew);
      expect(rule.shared['@mosetta/di']?.version).toBe('0.0.44');

      const catalog = {
        [distNew]: { id: distNew, internal: true, reference: { type: 'distribution', namespace: '@mosetta/editor', name: '__palette__', version: '0.0.96' } },
        [rootOld]: { id: rootOld, dependencies: [diOld] },
        [rootNew]: { id: rootNew, dependencies: [diNew] },
        [btnId]: { id: btnId, dependencies: [diOld] },
      };

      const aligned = alignPage(
        { id: 'home', reference: rootOld, children: [{ id: 'b1', reference: btnId, children: [] }] },
        catalog,
      );
      expect(aligned.doc.reference).toBe(rootNew);
      expect(aligned.catalog[btnId].dependencies).toContain(diNew);
    });

    it('routes multi-segment /api/server-action/<pkg>@<ver>/<tile>/server/<action> and parses moduleParts', async () => {
      const { fullServerTileId, serverActionRoute } = await importServerActionCore();
      const { moduleParts } = await importServerActionMcp();
      const { actionLineInstruction } = await importServerSiteComposition();

      const fullId = fullServerTileId({ namespace: '@acme/billing', name: 'forms/checkout', version: '1.2.3' });
      expect(fullId).toBe('@acme/billing@1.2.3/forms/checkout/server');

      const route = serverActionRoute(fullId, 'charge');
      expect(route).toBe('/api/server-action/@acme/billing@1.2.3/forms/checkout/server/charge');
      expect(moduleParts(fullId)).toEqual({ palette: '@acme/billing', name: 'forms/checkout' });

      const snap = {
        entities: [],
        catalog: {},
        graph: {},
        privateTileHostOf: new Map([[fullId, 'host']]),
        privateCatalog: { [fullId]: { id: fullId, integrity: 'sha256-test' } },
      };
      const instr = actionLineInstruction(route, [], [], [], snap);
      expect(instr).not.toBeInstanceOf(Response);
      expect(instr.cacheId).toBe(`sa:${fullId}`);
      const entryModule = Object.values(instr.modules)[0];
      expect(entryModule.path).not.toContain(`${LEGACY_MODULES_DIR}/`);
      expect(entryModule.path).toBe('@acme/billing@1.2.3/forms/checkout/checkout.server.mjs');
    });

    it('parses scoped preview overrides (<pkg>:<draft>) and evaluates BlockReader.blockFitsModule', async () => {
      const { overlayOf, overridesOf, parsePreviewOverride, withOverrides } = await importServerPreviewOverride();
      const { blockFitsModule } = await importServerBlockReader();

      const parsed = parsePreviewOverride('@acme/shop:pr-42-v1,@acme/shop.forms/button:pr-9-v2');
      expect(parsed).toBeTruthy();
      expect(parsed.rules).toEqual(
        expect.arrayContaining([
          { namespace: '@acme/shop', tile: null, draft: 'pr-42-v1' },
          { namespace: '@acme/shop', tile: 'forms/button', draft: 'pr-9-v2' },
        ]),
      );

      const draftComp = '@acme/shop@1.0.1/forms/button/component';
      const draftSrv = '@acme/shop@1.0.1/forms/button/server';
      const overlay = overlayOf(parsed, '@acme/shop', 'pr-9-v2', {
        public: [{ id: draftComp, dependencies: [] }],
        private: [{ id: draftSrv, dependencies: [] }],
      });
      expect(overlay.public.map((d) => d.id)).toContain(draftComp);
      expect(overlay.private.map((d) => d.id)).toContain(draftSrv);

      const leads = overridesOf([overlay]);
      const ledDoc = withOverrides({ id: 'p', reference: '@acme/shop@1.0.0/forms/button', children: [] }, leads);
      expect(ledDoc.reference).toBe('@acme/shop@1.0.1/forms/button');

      expect(blockFitsModule('@acme/shop@1.0.0/forms/button', '@acme/shop@1.0.0/forms/button/server')).toBe(true);
      expect(blockFitsModule('@acme/shop@1.0.0/forms/button', draftSrv, leads)).toBe(true);
    });

    it('validates canonical descriptors with @ and /, detects SSR engine IDs, and strips boundary headers', async () => {
      const { asDescriptor, inwardHeaders, isEngineId, outward } = await importServerBoundaryHeaders();

      const desc = asDescriptor({
        id: '@acme/shop@1.2.3/forms/button/server',
        assets: ['@acme/shop@1.2.3/forms/button/button.styles.css'],
      });
      expect(desc).toEqual({
        id: '@acme/shop@1.2.3/forms/button/server',
        integrity: undefined,
        assets: ['@acme/shop@1.2.3/forms/button/button.styles.css'],
      });
      expect(isEngineId('@mosetta/cabinet@0.0.50/main/ssr')).toBe(true);
      expect(isEngineId('@mosetta/cabinet@0.0.50/main/component')).toBe(false);

      const res = outward(new Response('ok', {
        headers: {
          'x-mosetta-matched-route': '/secret',
          'set-cookie': 'mosetta-look=1; Path=/',
          'x-public': 'kept',
        },
      }));
      expect(res.headers.has('x-mosetta-matched-route')).toBe(false);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(res.headers.get('x-public')).toBe('kept');

      const inward = inwardHeaders(new Headers({
        'x-mosetta-preview-override': '@acme/shop:pr-1',
        cookie: 'mosetta-look=1; theme=dark',
      }));
      expect(inward.has('x-mosetta-preview-override')).toBe(false);
      expect(inward.get('cookie')).toBe('theme=dark');
    });

    it('resolves scoped secret cascades (/, /@scope/pkg, /@scope/pkg/tile) in ProjectSecrets', async () => {
      const { MemorySecrets, ProjectSecrets, aesGcmSealer, scopesOfModule, secretScopeIssue } = await importServerSecrets();

      expect(secretScopeIssue('/')).toBeNull();
      expect(secretScopeIssue('/@acme/billing')).toBeNull();
      expect(secretScopeIssue('/@acme/billing/forms/checkout')).toBeNull();
      expect(scopesOfModule('@acme/billing', 'forms/checkout')).toEqual([
        '/',
        '/@acme/billing',
        '/@acme/billing/forms/checkout',
      ]);

      const secrets = new ProjectSecrets(new MemorySecrets(), aesGcmSealer(async () => makeTestSealerKeyB64()));
      expect((await secrets.set('p1', { scope: '/', name: 'API_KEY', value: 'root-val', secret: true }, 'u_1')).ok).toBe(true);
      expect((await secrets.set('p1', { scope: '/@acme/billing', name: 'API_KEY', value: 'pkg-val', secret: true }, 'u_1')).ok).toBe(true);
      expect((await secrets.set('p1', { scope: '/@acme/billing/forms/checkout', name: 'API_KEY', value: 'tile-val', secret: true }, 'u_1')).ok).toBe(true);

      expect(await secrets.resolve('p1', '@acme/billing', 'forms/checkout', 'API_KEY')).toBe('tile-val');
      expect(await secrets.resolve('p1', '@acme/billing', 'other', 'API_KEY')).toBe('pkg-val');
    });
  });

  describe('Tier 2: Script boot cascade, disabled distributions, invalid routes & secret isolation', () => {
    it('emits canonical loaderPath and orders deps/ CSS before tile CSS in collectBrowserBoot', async () => {
      const { collectBrowserBoot } = await importServerScriptEntries();

      const pageComp = '@acme/shop@1.0.0/page/component';
      const pageScript = '@acme/shop@1.0.0/page/script';
      const cssDep = 'deps/tokens@1.0.0/theme.css';

      const boot = collectBrowserBoot(
        { id: 'home', reference: pageComp, children: [] },
        {
          [pageComp]: { id: pageComp, assets: ['page.styles.css'], dependencies: [cssDep] },
          [pageScript]: { id: pageScript, assets: [], dependencies: [] },
          [cssDep]: { id: cssDep, assets: ['theme.css'], dependencies: [] },
        },
      );

      expect(boot.loaderPath).toBe('@acme/shop@1.0.0/page/loader.js');
      expect(boot.loaderPath).not.toContain(`${LEGACY_MODULES_DIR}/`);
      const depStyleIdx = boot.stylePaths.findIndex((s) => s.path.includes('deps/tokens@1.0.0/theme.css'));
      const tileStyleIdx = boot.stylePaths.findIndex((s) => s.path.includes('@acme/shop@1.0.0/page/page.styles.css'));
      expect(depStyleIdx).toBeGreaterThanOrEqual(0);
      expect(tileStyleIdx).toBeGreaterThan(depStyleIdx);
    });

    it('rejects disconnected scoped distributions with 404 DISTRIBUTION_DISCONNECTED', async () => {
      const { actionLineInstruction, disabledDistributionsOf } = await importServerSiteComposition();

      const disabled = disabledDistributionsOf(new Headers({
        'x-mosetta-disabled-distributions': '@acme/shop, blog, @acme/shop',
      }));
      expect(disabled).toEqual(['@acme/shop', 'blog']);

      const res = actionLineInstruction(
        '/api/server-action/@acme/shop@1.0.0/card/server/ping',
        [],
        disabled,
        [],
        { entities: [], catalog: {}, graph: {}, privateTileHostOf: new Map() },
      );
      expect(res).toBeInstanceOf(Response);
      expect(res.status).toBe(404);
      expect((await res.json()).error.code).toBe('DISTRIBUTION_DISCONNECTED');
    });

    it('rejects non-server facets, traversal routes, and cross-palette blockFitsModule calls', async () => {
      const { actionLineInstruction } = await importServerSiteComposition();
      const { blockFitsModule } = await importServerBlockReader();

      const badRoutes = [
        '/api/server-action/@acme/shop@1.0.0/card/component/run',
        '/api/server-action/@acme/shop@1.0.0/../secret/server/run',
        '/api/server-action/@acme/shop@1.0.0/card/server',
      ];
      for (const badPath of badRoutes) {
        const res = actionLineInstruction(badPath, [], [], [], null);
        expect(res).toBeInstanceOf(Response);
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe('BAD_SERVER_ACTION_ROUTE');
      }

      expect(blockFitsModule('@acme/other@1.0.0/card', '@acme/shop@1.0.0/card/server')).toBe(false);
      expect(blockFitsModule('@acme/shop@1.0.0/card', '@acme/shop@2.0.0/card/server')).toBe(false);
    });

    it('rejects invalid secret scopes and isolates HOST_HELD_SCOPE from module resolution', async () => {
      const { HOST_HELD_SCOPE, MemorySecrets, ProjectSecrets, aesGcmSealer, secretScopeIssue } = await importServerSecrets();

      expect(secretScopeIssue(HOST_HELD_SCOPE)).toBeTruthy();
      expect(secretScopeIssue('/@InvalidScope/pkg')).toBeTruthy();
      expect(secretScopeIssue('/@acme')).toBeTruthy();

      const secrets = new ProjectSecrets(new MemorySecrets(), aesGcmSealer(async () => makeTestSealerKeyB64()));
      await secrets.hold('p1', 'SERVICE_KEY', 'host-only-secret', 'system');
      expect(await secrets.held('p1', 'SERVICE_KEY')).toBe('host-only-secret');
      expect(await secrets.resolve('p1', '@host', 'x', 'SERVICE_KEY')).toBeNull();
    });

    it('discovers scoped service offers and upgrades internal tool server modules only', async () => {
      const { serverToolLeadOf, servicesOffered } = await importServerSiteEndpoints();

      const distId = formatDistributionId('@acme/billing', '2.0.0');
      const serviceId = formatTileId({ pkg: '@acme/billing', version: '2.0.0', tile: 'service', facet: 'server' });
      const offers = servicesOffered(
        [
          {
            id: distId,
            title: 'Acme Billing',
            reference: { type: 'distribution', namespace: '@acme/billing', name: '__palette__', version: '2.0.0' },
            service: { grant: ['@code', '@acme/billing'] },
          },
        ],
        (id) => id === serviceId,
      );
      expect(offers).toEqual([
        {
          brand: '@acme/billing',
          version: '2.0.0',
          title: 'Acme Billing',
          grant: ['@code', '@acme/billing'],
        },
      ]);

      const editorDist = formatDistributionId('@mosetta/editor', '0.0.96');
      const editorOld = formatTileId({ pkg: '@mosetta/editor', version: '0.0.95', tile: 'content', facet: 'server' });
      const editorNew = formatTileId({ pkg: '@mosetta/editor', version: '0.0.96', tile: 'content', facet: 'server' });
      const siteMod = formatTileId({ pkg: '@acme/shop', version: '1.0.0', tile: 'pay', facet: 'server' });

      const lead = serverToolLeadOf(
        {
          [editorDist]: {
            id: editorDist,
            internal: true,
            reference: { type: 'distribution', namespace: '@mosetta/editor', name: '__palette__', version: '0.0.96' },
          },
        },
        [editorOld, editorNew, siteMod],
      );
      expect(lead(editorOld)).toBe(editorNew);
      expect(lead(siteMod)).toBe(siteMod);
    });
  });
});

describe('Feature 7: Content, permissions, identity & settings', () => {
  describe('Tier 1: Scoped permissions, policies, live prefabs, page edits, settings & endpoints', () => {
    it('accepts scoped @scope/pkg permissions in PermissionCatalogue and OPERATION_RE', async () => {
      const { OPERATION_RE } = await importIdentityPolicy();
      const { PermissionCatalogue } = await importContentPermissionCatalogue();

      expect(OPERATION_RE.test('@acme/billing.refund')).toBe(true);
      expect(OPERATION_RE.test('@acme/billing.orders.cancel')).toBe(true);

      const distId = formatDistributionId('@acme/billing', '1.0.0');
      const catalogue = PermissionCatalogue.fromDescriptors([
        {
          id: distId,
          reference: { type: 'distribution', namespace: '@acme/billing', version: '1.0.0' },
          permissions: [
            { name: '@acme/billing.refund', target: 'project', title: 'Refund', about: 'Issue billing refunds' },
          ],
        },
      ]);
      expect(catalogue.get('@acme/billing.refund')?.title).toBe('Refund');
      expect(catalogue.get('content.read')?.title).toBe('Read content');
    });

    it('evaluates scoped @scope/pkg permissions in AccessPolicy and RolePolicy', async () => {
      const { AccessPolicy, COMMON_SCOPE, RolePolicy } = await importIdentityPolicy();

      const ops = [{ name: '@acme/billing.refund', target: 'resource' }];
      const roles = new RolePolicy(
        'proj_1',
        [
          {
            projectId: 'proj_1',
            id: 'biller',
            title: 'Biller',
            allowances: [{ permission: '@acme/billing.refund', scopeId: COMMON_SCOPE }],
            includes: [],
          },
        ],
        [COMMON_SCOPE],
        ops,
      );
      expect(roles.issues()).toEqual([]);

      const expanded = roles.expand([{ roleId: 'biller' }]);
      const policy = new AccessPolicy('proj_1', [COMMON_SCOPE]);
      expect(policy.can({ may: expanded }, '@acme/billing.refund', COMMON_SCOPE)).toBe(true);
      expect(policy.can({ may: expanded }, '@acme/billing.refund', 'other')).toBe(false);
    });

    it('handles canonical <pkg>@live/<name>/prefab refs and UnitExpander outlet expansion', async () => {
      const { UnitExpander, isOutletReference, prefabReference, unitOf } = await importContentUnits();

      const ref = prefabReference('@acme/shop', 'header');
      expect(ref).toBe('@acme/shop@live/header/prefab');
      expect(unitOf(ref)).toEqual({ namespace: '@acme/shop', name: 'header' });
      expect(isOutletReference('@mosetta/ui-kit-react@0.0.9/outlet')).toBe(true);

      const expanded = await UnitExpander.expand(
        {
          id: 'root',
          reference: '@acme/shop@1.0.0/layout',
          children: [
            { id: 'hdr', reference: ref, children: [{ id: 'inner', reference: '@acme/shop@1.0.0/text', children: [] }] },
          ],
        },
        async (unit) => ({
          rev: 4,
          root: {
            id: 'u-root',
            reference: '@acme/shop@1.0.0/layout',
            children: [{ id: 'slot-out', reference: '@mosetta/ui-kit-react@0.0.9/outlet', children: [] }],
          },
          ...(unit ? {} : {}),
        }),
      );
      expect(expanded.units).toEqual([{ namespace: '@acme/shop', name: 'header', rev: 4 }]);
      expect(expanded.doc.children[0].id).toBe('hdr/slot-out');
      expect(expanded.doc.children[0].children[0].id).toBe('inner');
    });

    it('applies insert, reference, upgrade, and PageOutline formatting on scoped canonical IDs', async () => {
      const { PageEditEngine, PageOutline } = await importContentPageEdits();

      const initialPage = {
        id: 'page',
        pattern: '/',
        reference: '@acme/site@1.0.0/layout',
        children: [],
      };
      const inserted = PageEditEngine.applyEdits(initialPage, [
        {
          op: 'insert',
          parent: 'page',
          block: { id: 'btn1', reference: '@acme/ui@1.0.0/forms/button', settings: { label: 'Buy' } },
        },
        {
          op: 'reference',
          node: 'btn1',
          reference: '@acme/ui@1.1.0/forms/button',
        },
        {
          op: 'upgrade',
          palette: '@acme/ui',
          version: '1.2.0',
        },
      ]);

      expect(inserted.page.children[0].reference).toBe('@acme/ui@1.2.0/forms/button');
      const outline = PageOutline.outlineOf(inserted.page);
      expect(outline).toContain('@acme/ui/forms/button');
      expect(PageOutline.nodesOf(inserted.page).find((n) => n.id === 'btn1')?.block).toBe('@acme/ui/forms/button');
    });

    it('resolves blockSchemas fallback versions and formats settingsIssueLine for canonical IDs', async () => {
      const { blockSchemas, settingsIssueLine, treeSettingsIssues } = await importSettingsCheck();

      const schemaOf = blockSchemas([
        {
          id: '@acme/ui@1.2.0/card',
          reference: { namespace: '@acme/ui', name: 'card', type: 'component', version: '1.2.0' },
          settings: {
            type: 'object',
            properties: { title: { type: 'string' } },
            required: ['title'],
            additionalProperties: false,
          },
        },
      ]);

      expect(schemaOf('@acme/ui@1.0.0/card')).toEqual(
        expect.objectContaining({ version: '1.2.0', own: false }),
      );

      const issues = treeSettingsIssues(
        {
          id: 'root',
          reference: '@acme/site@1.0.0/page',
          children: [{ id: 'c1', reference: '@acme/ui@1.0.0/card', settings: {} }],
        },
        schemaOf,
      );
      expect(issues).toHaveLength(1);
      expect(settingsIssueLine(issues[0])).toContain('@acme/ui/card');
    });

    it('handles canonical server endpoints, version rewriting, and withoutDistributions for scoped packages', async () => {
      const { endpointEntryOf } = await importContentEndpoints();
      const { versionOfReference, withVersion } = await importContentVersions();
      const { withoutDistributions } = await importContentUnits();

      const entry = endpointEntryOf({
        pattern: '/webhooks/stripe',
        reference: '@acme/shop@1.0.0/webhooks/stripe/server',
        endpoint: { kind: 'handler', handler: 'onStripe' },
      });
      expect(entry).toEqual({
        pattern: '/webhooks/stripe',
        kind: 'handler',
        module: '@acme/shop@1.0.0/webhooks/stripe/server',
        handler: 'onStripe',
      });

      expect(versionOfReference('@acme/shop@1.2.3/forms/button')).toBe('1.2.3');
      expect(versionOfReference('@acme/shop@live/header/prefab')).toBeNull();
      expect(withVersion('@acme/shop@1.2.3/forms/button', '2.0.0')).toBe('@acme/shop@2.0.0/forms/button');

      const pruned = withoutDistributions(
        {
          id: 'root',
          reference: '@acme/shop@1.0.0/page',
          children: [
            { id: 'ad', reference: '@acme/ads@1.0.0/banner', children: [] },
            { id: 'ok', reference: '@acme/shop@1.0.0/card', children: [] },
          ],
        },
        ['@acme/ads'],
      );
      expect(pruned.children.map((c) => c.id)).toEqual(['ok']);
    });
  });

  describe('Tier 2: Permission errors, service grant bounds, reserved routes & edit rejections', () => {
    it('rejects mismatched package prefix or legacy distribution ID in PermissionCatalogue', async () => {
      const { PermissionCatalogue, PermissionCatalogueError } = await importContentPermissionCatalogue();

      const valid = new PermissionCatalogue([
        {
          brand: '@acme/billing',
          permissions: [{ name: '@acme/billing.refund', target: 'project', title: 'Refund', about: 'Refunds' }],
        },
      ]);
      expect(valid.get('@acme/billing.refund')?.title).toBe('Refund');

      let prefixErr = null;
      try {
        new PermissionCatalogue([
          {
            brand: '@acme/billing',
            permissions: [{ name: 'other.op', target: 'project', title: 'Other', about: 'Wrong palette' }],
          },
        ]);
      } catch (err) {
        prefixErr = err;
      }
      expect(prefixErr).toBeInstanceOf(PermissionCatalogueError);
      expect(prefixErr.message).toContain('other.op');
      expect(prefixErr.message).toContain('@acme/billing');

      expect(() => PermissionCatalogue.fromDescriptors([
        {
          id: '@acme/billing@1.0.0/wrong/component',
          reference: { type: 'distribution', namespace: '@acme/billing', version: '1.0.0' },
          permissions: [],
        },
      ])).toThrow(PermissionCatalogueError);

      const legacyDistId = `${LEGACY_NS_MARKER}acme_t_distribution_n_acme_v_1_0_0`;
      expect(() => PermissionCatalogue.fromDescriptors([
        {
          id: legacyDistId,
          reference: { type: 'distribution', namespace: 'acme', version: '1.0.0' },
          permissions: [],
        },
      ])).toThrow(PermissionCatalogueError);
    });

    it('rejects invalid OPERATION_RE and service.grant patterns via parseMosettaManifest', async () => {
      const { OPERATION_RE } = await importIdentityPolicy();

      expect(OPERATION_RE.test('@Uppercase/pkg.op')).toBe(false);
      expect(OPERATION_RE.test('../bad.op')).toBe(false);
      expect(OPERATION_RE.test('')).toBe(false);

      expect(() => parseMosettaManifest({
        service: { grant: ['@previews', '@acme/billing', '@acme/billing/forms/checkout'] },
      })).not.toThrow();
      expect(() => parseMosettaManifest({ service: { grant: ['@unknownDoor'] } })).toThrow();
      expect(() => parseMosettaManifest({ service: { grant: ['../escape'] } })).toThrow();
    });

    it('rejects reserved prefixes and non-server facets in endpointEntryOf', async () => {
      const { endpointEntryOf } = await importContentEndpoints();

      expect(endpointEntryOf({
        pattern: '/__mosetta__/foo',
        reference: '@acme/shop@1.0.0/api/server',
        endpoint: { kind: 'handler', handler: 'run' },
      })).toBeNull();
      expect(endpointEntryOf({
        pattern: '/api/server-action/foo',
        reference: '@acme/shop@1.0.0/api/server',
        endpoint: { kind: 'handler', handler: 'run' },
      })).toBeNull();
      expect(endpointEntryOf({
        pattern: '/hooks/ok',
        reference: '@acme/shop@1.0.0/card/component',
        endpoint: { kind: 'handler', handler: 'run' },
      })).toBeNull();
      expect(endpointEntryOf({
        pattern: '/hooks/legacy',
        reference: `${LEGACY_NS_MARKER}acme_t_server_n_api_v_1_0_0`,
        endpoint: { kind: 'handler', handler: 'run' },
      })).toBeNull();
    });

    it('rejects malformed canonical references and absent upgrade palettes in PageEditEngine', async () => {
      const { PageEditEngine, PageEditError } = await importContentPageEdits();

      const page = {
        id: 'root',
        pattern: '/',
        reference: '@acme/site@1.0.0/layout',
        children: [{ id: 'n1', reference: '@acme/ui@1.0.0/card', children: [] }],
      };

      expect(() => PageEditEngine.applyEdits(page, [
        { op: 'reference', node: 'n1', reference: 'not-a-canonical-ref' },
      ])).toThrow(PageEditError);

      expect(() => PageEditEngine.applyEdits(page, [
        { op: 'reference', node: 'n1', reference: `${LEGACY_NS_MARKER}acme_t_component_n_card_v_1_0_0` },
      ])).toThrow(PageEditError);

      expect(() => PageEditEngine.applyEdits(page, [
        { op: 'upgrade', palette: '@acme/absent', version: '2.0.0' },
      ])).toThrow(PageEditError);
    });

    it('supports scoped projectNamespaceOf and prefabPath while rejecting invalid prefab traversal', async () => {
      const { prefabPath, prefabReference, projectNamespaceOf, unitOf } = await importContentUnits();

      expect(projectNamespaceOf({ namespace: '@acme/shop' })).toBe('@acme/shop');
      expect(prefabPath('@acme/shop', 'header')).toBe('prefabs/@acme/shop/header.json');
      expect(unitOf(prefabReference('../evil', 'x'))).toBeNull();
    });
  });
});

describe('Feature 10: Tenancy, host-platform & services', () => {
  describe('Tier 1: Scoped palette claims, apiHost routes, template generation, prefabs & services', () => {
    it('accepts scoped @scope/pkg palette brands in tenancy model and MemoryRegistry', async () => {
      const { MemoryRegistry, asDisabledDistributions, paletteBrandIssue } = await importTenancy();

      expect(paletteBrandIssue('@acme/shop')).toBeNull();
      expect(asDisabledDistributions(['@acme/shop', 'blog', '@acme/shop'])).toEqual(['@acme/shop', 'blog']);

      const reg = new MemoryRegistry({
        people: [{ id: 'u_1', via: 'github', login: 'alice', email: 'alice@example.test' }],
      });
      const created = await reg.create({
        subdomain: 'shop-site',
        owner: { id: 'u_1', via: 'github', login: 'alice' },
        status: 'active',
        newcomerLimit: 5,
      });
      expect(created.ok).toBe(true);

      const ensured = await reg.ensurePalette(created.project.id, '@acme/shop');
      expect(ensured.ok).toBe(true);
      expect(ensured.palette.brand).toBe('@acme/shop');
      const loaded = await reg.byId(created.project.id);
      expect(loaded?.palettes).toContain('@acme/shop');
    });

    it('routes scoped @acme/shop and percent-encoded %40acme%2Fshop endpoints in serveApi', async () => {
      const { apiPaletteProject, serveApi } = await importHostApi();
      const { MemoryRegistry } = await importTenancy();

      const reg = new MemoryRegistry({
        people: [{ id: 'u_1', via: 'github', login: 'alice', email: 'alice@example.test' }],
      });
      const created = await reg.create({
        subdomain: 'shop-site',
        owner: { id: 'u_1', via: 'github', login: 'alice' },
        status: 'active',
        newcomerLimit: 5,
      });
      expect(created.ok).toBe(true);
      const host = makeMockApiHost(reg, { project: created.project.namespace, brand: '@acme/shop', apiPaletteProject });

      const paths = [
        ['GET', 'https://api.example.test/v1/palettes/@acme/shop/sources'],
        ['GET', 'https://api.example.test/v1/palettes/%40acme%2Fshop/released'],
        ['POST', 'https://api.example.test/v1/code/palettes/@acme/shop/push'],
        ['POST', 'https://api.example.test/v1/builds/palettes/@acme/shop'],
      ];
      for (const [method, url] of paths) {
        const res = await serveApi(new Request(url, { method }), host);
        expect(res.status, `${method} ${url}`).toBe(200);
      }

      const draftRes = await serveApi(
        new Request('https://api.example.test/v1/code/palettes/%40acme%2Fshop/draft', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ channel: 'pr-1' }),
        }),
        host,
      );
      expect(draftRes.status).toBe(200);
      const draftBody = await draftRes.json();
      expect(draftBody.draft?.id).toBe('pr-1');
      expect(draftBody.look).toContain(encodeURIComponent('@acme/shop:pr-1'));
    });

    it('generates package.json#exports+mosetta templates without legacy manifest in paletteRelease', async () => {
      const { frameworkVersionsOf, nextVersion, paletteTemplate } = await importHostPaletteRelease();

      const versions = frameworkVersionsOf([
        'deps/@mosetta/react@0.0.44',
        'deps/react@19.2.0',
        '@mosetta/ui-kit-react@0.0.9/__palette__/distribution',
      ]);
      expect(versions).toEqual({ framework: '0.0.44', react: '19.2.0', uiKit: '0.0.9' });

      const tpl = paletteTemplate('@acme/shop', versions);
      expect(tpl[LEGACY_MANIFEST_NAME]).toBeUndefined();
      const pkg = JSON.parse(tpl['package.json']);
      expect(pkg.name).toBe('@acme/shop');
      expect(pkg.exports).toBeTruthy();
      expect(pkg.mosetta).toBeTruthy();
      expect(pkg.mosetta.brand).toBeUndefined();
      expect(pkg.mosetta.type).toBeUndefined();
      expect(pkg.mosetta.libraries).toBeUndefined();

      expect(nextVersion('@acme/shop', ['@acme/shop@0.0.3/__palette__/distribution'], '0.0.1')).toBe('0.0.4');
    });

    it('remaps scoped live prefab references cleanly in remapTemplateDocument', async () => {
      const { remapTemplateDocument } = await importHostPlatformTemplate();

      const doc = {
        id: 'home',
        reference: '@mosetta/template@1.0.0/layout',
        fallback: '@mosetta/template@live/fallback/prefab',
        children: [
          { id: 'h1', reference: '@mosetta/template@live/theme/prefab', settings: { tone: 'warm' }, children: [] },
          { id: 'h2', reference: '@mosetta/ui-kit-react@0.0.9/heading', children: [] },
        ],
      };

      const remapped = remapTemplateDocument('pages', doc, '@mosetta/template', '@acme/site');
      expect(remapped.fallback).toBe('@acme/site@live/fallback/prefab');
      expect(remapped.children[0].reference).toBe('@acme/site@live/theme/prefab');
      expect(remapped.children[0].settings).toEqual({ tone: 'warm' });
      expect(remapped.children[1].reference).toBe('@mosetta/ui-kit-react@0.0.9/heading');
    });

    it('handles scoped brands, [A-Z0-9_]+ secret names, multi-segment actions, and grants in ServiceProtocolCodec', async () => {
      const { ServiceProtocolCodec } = await importServicesCodec();

      const secretKey = ServiceProtocolCodec.brandSecretName('@acme/billing');
      const declinedKey = ServiceProtocolCodec.declinedSecretName('@acme/billing');
      expect(secretKey).toMatch(/^SERVICE_[A-Z0-9_]+$/);
      expect(declinedKey).toMatch(/^NO_SERVICE_[A-Z0-9_]+$/);
      expect(secretKey).not.toMatch(/[@/.-]/);
      expect(secretKey).not.toBe(ServiceProtocolCodec.brandSecretName('acme-billing'));

      const parsedAction = ServiceProtocolCodec.actionOfPath('/api/server-action/@acme/billing@1.2.0/forms/pay/server/charge');
      expect(parsedAction).toEqual({
        fullId: '@acme/billing@1.2.0/forms/pay/server',
        brand: '@acme/billing',
        tile: 'forms/pay',
        action: 'charge',
      });

      const grant = ServiceProtocolCodec.grantOf(['@previews', '@acme/billing', '@acme/billing/forms/pay']);
      expect(grant).toEqual(['@previews', '@acme/billing', '@acme/billing/forms/pay']);
      expect(ServiceProtocolCodec.grantAllows(grant, '@acme/billing', 'forms/pay')).toBe(true);
    });

    it('builds scoped callback destinations and parses scoped DEFAULT_SERVICES brands', async () => {
      const { hostCallbackDestinations } = await importHostExecution();
      const { defaultServicesOf } = await importHostWiringConfig();

      const dests = hostCallbackDestinations(
        'https://site.test',
        { api: 'https://api.test', palette: '@acme/shop' },
        true,
      );
      const apiDest = dests.find((d) => d.origin === 'https://api.test');
      expect(apiDest?.paths.map((p) => p.path)).toEqual(
        expect.arrayContaining([
          '/v1/palettes/@acme/shop',
          '/v1/code/palettes/@acme/shop',
          '/v1/builds/palettes/@acme/shop',
        ]),
      );

      expect(defaultServicesOf('[{"publisher":"https://assistant.test","brand":"@mosetta/assistant"}]')).toEqual([
        { publisher: 'https://assistant.test', brand: '@mosetta/assistant' },
      ]);
    });
  });

  describe('Tier 2: Brand rejections, API error paths, grant filtering & origin rules', () => {
    it('rejects reserved/invalid brands and cross-project brand claims in tenancy', async () => {
      const { MemoryRegistry, paletteBrandIssue } = await importTenancy();

      expect(paletteBrandIssue('cabinet')).toBeTruthy();
      expect(paletteBrandIssue('mosetta-evil')).toBeTruthy();
      expect(paletteBrandIssue('@Upper/Pkg')).toBeTruthy();
      expect(paletteBrandIssue('../bad')).toBeTruthy();

      const reg = new MemoryRegistry({
        people: [{ id: 'u_1', via: 'github', login: 'alice', email: 'alice@example.test' }],
      });
      const p1 = await reg.create({ subdomain: 'site-one', owner: { id: 'u_1', via: 'github', login: 'alice' }, status: 'active', newcomerLimit: 5 });
      const p2 = await reg.create({ subdomain: 'site-two', owner: { id: 'u_1', via: 'github', login: 'alice' }, status: 'active', newcomerLimit: 5 });
      expect(p1.ok).toBe(true);
      expect(p2.ok).toBe(true);
      await reg.ensurePalette(p1.project.id, '@acme/shop');
      const conflict = await reg.ensurePalette(p2.project.id, '@acme/shop');
      expect(conflict.ok).toBe(false);
      expect(conflict.code).toBe('BRAND_TAKEN');
    });

    it('returns 400/404 on invalid scoped routes and 409 BRAND_TAKEN without citing legacy manifest', async () => {
      const { apiPaletteProject, serveApi } = await importHostApi();
      const { MemoryRegistry } = await importTenancy();

      const reg = new MemoryRegistry({
        people: [{ id: 'u_1', via: 'github', login: 'alice', email: 'alice@example.test' }],
      });
      const p1 = await reg.create({ subdomain: 'site-a', owner: { id: 'u_1', via: 'github', login: 'alice' }, status: 'active', newcomerLimit: 5 });
      const p2 = await reg.create({ subdomain: 'site-b', owner: { id: 'u_1', via: 'github', login: 'alice' }, status: 'active', newcomerLimit: 5 });
      expect(p1.ok).toBe(true);
      expect(p2.ok).toBe(true);
      await reg.ensurePalette(p1.project.id, '@acme/shop');

      const host2 = {
        ...makeMockApiHost(reg, { project: p2.project.namespace, brand: '@acme/shop', apiPaletteProject }),
        ensurePalette: async (brand) => {
          const res = await reg.ensurePalette(p2.project.id, brand);
          return res.ok ? { ok: true, paletteId: res.palette.id } : { ok: false, code: res.code, message: res.message };
        },
      };

      const badRes = await serveApi(new Request('https://api.example.test/v1/palettes/%40acme%2F..%2Fevil/sources'), host2);
      expect([400, 404]).toContain(badRes.status);

      const conflictRes = await serveApi(
        new Request('https://api.example.test/v1/code/palettes/@acme/shop/push', { method: 'POST' }),
        host2,
      );
      expect(conflictRes.status).toBe(409);
      const conflictText = await conflictRes.text();
      expect(JSON.parse(conflictText).error?.code).toBe('BRAND_TAKEN');
      expect(conflictText).not.toContain(LEGACY_MANIFEST_NAME);
    });

    it('filters scoped service modules in ServiceProtocolCodec.grantedListing', async () => {
      const { ServiceProtocolCodec } = await importServicesCodec();

      const listingRes = new Response(
        JSON.stringify({
          modules: [
            { module: '@acme/billing@1.0.0/pay/server', actions: [], handlers: [] },
            { module: '@acme/billing@1.0.0/admin/server', actions: [], handlers: [] },
            { module: '@other/pkg@1.0.0/x/server', actions: [], handlers: [] },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

      const filtered = await ServiceProtocolCodec.grantedListing(listingRes, ['@acme/billing/pay']);
      const data = await filtered.json();
      expect(data.modules.map((m) => m.module)).toEqual(['@acme/billing@1.0.0/pay/server']);
    });

    it('admits valid scoped actions/callbacks and rejects mismatched brand or unauthorized code.release in PublisherServiceInvocation', async () => {
      const { PublisherServiceInvocation } = await importServicesInvocation();

      const inv = new PublisherServiceInvocation(makeSampleServicePlan('@acme/billing'), makeSampleServicePorts('@acme/billing'));

      const admitted = await inv.admit(
        new Request('https://publisher.example.test/api/server-action/@acme/billing@1.0.0/pay/server/run', { method: 'POST' }),
        async (req, bind) => {
          const bound = await bind(req, { moduleId: '@acme/billing@1.0.0/pay/server', endpoint: false });
          expect(bound.request.headers.get('x-mosetta-identity')).toBeTruthy();
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      );
      expect(admitted.status).toBe(200);

      const cbRes = await inv.callback(
        new Request('https://api.example.test/v1/palettes/@acme/shop/sources', { method: 'GET' }),
        { fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) },
      );
      expect(cbRes.status).toBe(200);

      await expect(
        inv.admit(
          new Request('https://publisher.example.test/api/server-action/@other/billing@1.0.0/pay/server/run', { method: 'POST' }),
          async () => new Response('should-not-run'),
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        inv.callback(
          new Request('https://api.example.test/v1/palettes/@acme/shop/release', { method: 'POST' }),
          { fetch: async () => new Response('ok') },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('matches canonical @mosetta/editor and @mosetta/cabinet server modules in platformOriginRulesOf', async () => {
      const { platformOriginRulesOf } = await importHostWiringAuthorities();

      const providersJson = JSON.stringify([
        { name: 'platform-private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://priv.test/platform/' } },
        { name: 'cabinet-private', store: 'private-code', intent: 'read', source: 'cabinet', connector: { transport: 'web', url: 'https://priv.test/cabinet/' } },
      ]);
      const rules = platformOriginRulesOf('origin', providersJson);
      expect(rules?.length).toBeGreaterThanOrEqual(2);

      const contentRule = rules.find((r) => r.slot === 'content');
      const personalRule = rules.find((r) => r.slot === 'personal');
      expect(contentRule?.modulePattern.test('@mosetta/editor@0.0.96/content/server')).toBe(true);
      expect(personalRule?.modulePattern.test('@mosetta/editor@0.0.96/memory/server')).toBe(true);
      expect(contentRule?.modulePattern.test('@other/pkg@0.0.1/content/server')).toBe(false);
    });
  });
});

describe('Feature 11: Editor, MCP, telemetry, VPS & Cloudflare adapters', () => {
  describe('Tier 1: Embedded runtime, editor models, MCP tools, telemetry & VPS loopback', () => {
    it('builds canonical tileRefs, catalog, distribution IDs, and detectVersion in EmbeddedEditorRuntime', async () => {
      const { EmbeddedEditorRuntime } = await importEditorEmbedded();

      expect(EmbeddedEditorRuntime.tileRef('@acme/shop', 'forms/card', '1.2.3')).toBe('@acme/shop@1.2.3/forms/card');
      const refs = EmbeddedEditorRuntime.editorRefsFor('0.0.96');
      expect(refs.canvas).toBe('@mosetta/editor@0.0.96/canvas');
      expect(refs.tree).toBe('@mosetta/editor@0.0.96/treeView');
      expect(refs.bridge).toBe('@mosetta/editor@0.0.96/previewBridge');

      const bundle = EmbeddedEditorRuntime.buildCatalog({
        palette: { brand: '@acme/shop', version: '1.2.3', title: 'Acme Shop' },
        tiles: [{ name: 'forms/card', component: { Component: () => null } }],
        editorRefs: refs,
      });
      expect(bundle.catalog[0].id).toBe('@acme/shop@1.2.3/forms/card');
      expect(bundle.distributions[0].id).toBe('@acme/shop@1.2.3/__palette__/distribution');

      const fakeDoc = {
        getElementById: (id) => (id === 'pageContent' ? { textContent: JSON.stringify({ reference: '@mosetta/editor@0.0.97/canvas' }) } : null),
        querySelectorAll: () => [],
      };
      expect(EmbeddedEditorRuntime.detectVersion(fakeDoc)).toBe('0.0.97');
    });

    it('handles scoped @scope/pkg in roleRoute, ApiOffersModel, BlockDraftRules, and PaletteServerModel', async () => {
      const { roleRoute } = await importEditorRoleRoutes();
      const { ApiOffersModel } = await importEditorApiClient();
      const { BlockDraftRules } = await importEditorBlockDrafts();
      const { PaletteServerModel } = await importEditorPaletteServerClient();

      expect(roleRoute({ brand: '@acme/assistant', version: '0.0.5', workbench: { assistant: 'chat.reply' } }, 'assistant'))
        .toBe('/api/server-action/@acme/assistant@0.0.5/chat/server/reply');

      expect(ApiOffersModel.moduleParts('@acme/assistant@0.0.5/chat/server')).toEqual({
        palette: '@acme/assistant',
        name: 'chat',
        version: '0.0.5',
      });

      const updatedDrafts = BlockDraftRules.withBlockDraft(undefined, '@acme/shop@1.0.0/card', 'pr-1-v1');
      expect(updatedDrafts).toBe('@acme/shop.card:pr-1-v1');
      expect(BlockDraftRules.draftOfBlock(updatedDrafts, '@acme/shop@1.0.0/card')).toBe('pr-1-v1');

      const tools = PaletteServerModel.toolsOf('@acme/assistant/chat', [
        { module: '@acme/assistant@0.0.5/chat/server', actions: [{ name: 'reply', tool: 'reply_tool', readOnly: false }], handlers: [] },
        { module: '@acme/assistant@0.0.5/other/server', actions: [{ name: 'skip', tool: 'skip_tool', readOnly: true }], handlers: [] },
      ]);
      expect(tools).toEqual([{ name: 'reply_tool', changes: true }]);
    });

    it('invokes scoped MCP tools across McpSiteCaller, McpCodeToolset, and McpCatalogToolset', async () => {
      const { McpCatalogToolset, McpCodeToolset, McpSiteCaller } = await importMcp();

      expect(McpSiteCaller.editorContentModuleOf({
        version: 1,
        palettes: { '@mosetta/editor': { latest: '0.0.96', versions: ['0.0.96'] } },
      })).toBe('@mosetta/editor@0.0.96/content/server');

      const calledUrls = [];
      const codeToolset = new McpCodeToolset(
        makeMockCodeReach({ brand: '@acme/shop', siteSubdomain: 'shop', calledUrls }),
        { id: 'u_1', via: 'github', login: 'alice' },
      );

      const codeTools = codeToolset.tools();
      const callAction = codeTools.find((t) => t.name === 'call_action');
      const buildDraft = codeTools.find((t) => t.name === 'build_draft');

      const actionRes = await callAction.call({ site: 'shop', tile: 'forms/checkout', action: 'submit', input: {} });
      expect(calledUrls[0]).toBe('https://shop.projects.example.test/api/server-action/@acme/shop@1.0.0/forms/checkout/server/submit');
      expect(actionRes.tile).toBe('@acme/shop@1.0.0/forms/checkout/server');

      const draftRes = await buildDraft.call({ site: 'shop', note: 'test' });
      expect(draftRes.ok).toBe(true);
      expect(draftRes.override).toBe('@acme/shop:pr-1');
      expect(draftRes.look).toBe('https://shop.example.test');

      const fakeSiteCaller = {
        caller: { id: 'u_1', via: 'github', login: 'alice' },
        componentsOf: async () => [
          {
            id: '@acme/ui@1.0.0/card/component',
            reference: { namespace: '@acme/ui', name: 'card', type: 'component', version: '1.0.0' },
            assets: [],
            dependencies: [],
            hasEditor: false,
          },
        ],
        schemasOf: async () => () => ({ schema: { type: 'object', properties: {} }, version: '1.0.0', own: true }),
      };
      const catTools = new McpCatalogToolset(fakeSiteCaller).tools();
      const describeBlock = catTools.find((t) => t.name === 'describe_block');
      const described = await describeBlock.call({ site: 'shop', reference: '@acme/ui/card' });
      expect(described.reference).toBe('@acme/ui@1.0.0/card/component');
    });

    it('preserves scoped brand and nested tileName in TelemetrySchemaCatalog.build', async () => {
      const { TelemetrySchemaCatalog } = await importTelemetrySchema();

      const cat = TelemetrySchemaCatalog.build('proj_1', [
        {
          reference: { namespace: '@acme/shop', name: 'forms/button', version: '1.2.3' },
          paletteTelemetryEvents: [{ name: 'shop.ready', stage: 'client', description: 'Ready', fields: {} }],
          telemetryEvents: [{ name: 'btn.clicked', stage: 'client', description: 'Clicked', fields: {} }],
        },
      ]);
      expect(cat.schemaHash).toBeTruthy();
      expect(cat.groups.some((g) => g.brand === 'mosetta-host')).toBe(true);
      expect(cat.groups.some((g) => g.brand === '@acme/shop' && g.tileName === 'forms/button' && g.version === '1.2.3')).toBe(true);
    });

    it('serves scoped @scope/pkg and %40scope%2Fpkg artifacts via VPS providers & VpsInternalLoopback', async () => {
      const { resolveVpsProviders } = await importVpsProviders();
      const { VpsInternalLoopback } = await importVpsLoopback();

      const cfg = {
        env: {},
        codeOrigin: 'https://code.vps.test',
        cdnOrigin: 'https://cdn.vps.test',
        mediaCdnOrigin: 'https://cdn.vps.test',
        codeBucket: 'code-pub',
        codePrivateBucket: 'code-priv',
        projectsBucket: 'projects',
        cdnBucket: 'cdn',
        s3InternalEndpoint: 'http://127.0.0.1:3900',
        s3ProviderEndpoint: 'https://s3.vps.test',
        s3Region: 'garage',
        s3Credentials: { accessKeyId: 'k', secretAccessKey: 's' },
        s3PublicReadCredentials: { accessKeyId: 'public-read-fixture', secretAccessKey: 'public-fixture' },
        garageWebEndpoint: null,
        garageWebDomain: '',
      };
      const providers = resolveVpsProviders(cfg);
      expect(providers.platformProvidersRaw).toContain('projects/{subdomain}/');

      const seenS3Urls = [];
      const loopback = new VpsInternalLoopback({
        config: cfg,
        baseFetch: async (url) => {
          seenS3Urls.push(String(url));
          return new Response('export const ok = true;', { status: 200 });
        },
        now: () => 1_700_000_000_000,
        devIdp: null,
      });

      const urls = [
        'https://code.vps.test/projects/shop/@acme/shop@1.0.0/card/card.component.js',
        'https://code.vps.test/projects/shop/%40acme%2Fshop@1.0.0/card/card.component.js',
        'https://code.vps.test/projects/platform/deps/@mosetta/react@0.0.44/react@0.0.44.js',
      ];
      for (const u of urls) {
        const res = await loopback.fetch(new Request(u, { method: 'GET' }));
        expect(res.status).toBe(200);
      }
      expect(decodeURIComponent(seenS3Urls[0])).toContain('projects/shop/@acme/shop@1.0.0/card/card.component.js');
      expect(decodeURIComponent(seenS3Urls[1])).toContain('projects/shop/@acme/shop@1.0.0/card/card.component.js');
      expect(decodeURIComponent(seenS3Urls[2])).toContain('projects/platform/deps/@mosetta/react@0.0.44/react@0.0.44.js');
    });
  });

  describe('Tier 2: Editor boundaries, MCP errors, telemetry dedup, VPS security & deploy configs', () => {
    it('rejects invalid brand/semver in roleRoute and ignores prefab refs in BlockDraftRules', async () => {
      const { roleRoute } = await importEditorRoleRoutes();
      const { BlockDraftRules } = await importEditorBlockDrafts();

      expect(roleRoute({ brand: 'BadBrand', version: '1.0.0', workbench: { assistant: 'chat.reply' } }, 'assistant')).toBeNull();
      expect(roleRoute({ brand: '@acme/shop', version: 'bad', workbench: { assistant: 'chat.reply' } }, 'assistant')).toBeNull();

      const prefabRef = '@acme/shop@live/header/prefab';
      expect(BlockDraftRules.draftsOfBlock([{ palette: '@acme/shop', drafts: [{ id: 'd1', blocks: ['header'] }] }], prefabRef)).toEqual([]);
      expect(BlockDraftRules.withBlockDraft('@acme/shop.card:pr-1', prefabRef, 'pr-2')).toBe('@acme/shop.card:pr-1');
    });

    it('rejects traversal in McpCodeToolset call_action and throws McpToolError for missing describe_block', async () => {
      const { McpCatalogToolset, McpCodeToolset, McpToolError } = await importMcp();

      const codeToolset = new McpCodeToolset(
        makeMockCodeReach({ brand: '@acme/shop', siteSubdomain: 'shop' }),
        { id: 'u_1', via: 'github', login: 'alice' },
      );
      const callAction = codeToolset.tools().find((t) => t.name === 'call_action');
      await expect(callAction.call({ site: 'shop', tile: '../evil', action: 'run' })).rejects.toThrow(McpToolError);

      const catToolset = new McpCatalogToolset({
        caller: { id: 'u_1', via: 'github', login: 'alice' },
        componentsOf: async () => [],
        schemasOf: async () => () => null,
      });
      const describeBlock = catToolset.tools().find((t) => t.name === 'describe_block');
      await expect(describeBlock.call({ site: 'shop', reference: '@acme/ui/missing' })).rejects.toThrow(McpToolError);
    });

    it('returns null from McpSiteCaller.editorContentModuleOf when @mosetta/editor distribution is absent', async () => {
      const { McpSiteCaller } = await importMcp();

      expect(McpSiteCaller.editorContentModuleOf({ version: 1, palettes: {} })).toBeNull();
      expect(McpSiteCaller.editorContentModuleOf({
        version: 1,
        palettes: { '@acme/other': { latest: '1.0.0', versions: ['1.0.0'] } },
      })).toBeNull();
    });

    it('deduplicates repeated palette and tile telemetry groups in TelemetrySchemaCatalog.build', async () => {
      const { TelemetrySchemaCatalog } = await importTelemetrySchema();

      const desc = {
        reference: { namespace: '@acme/shop', name: 'forms/button', version: '1.2.3' },
        paletteTelemetryEvents: [{ name: 'shop.ready', stage: 'client', description: 'Ready', fields: {} }],
        telemetryEvents: [{ name: 'btn.clicked', stage: 'client', description: 'Clicked', fields: {} }],
      };
      const cat = TelemetrySchemaCatalog.build('proj_1', [desc, desc]);
      const paletteGroups = cat.groups.filter((g) => g.brand === '@acme/shop' && !g.tileName);
      const tileGroups = cat.groups.filter((g) => g.brand === '@acme/shop' && g.tileName === 'forms/button');
      expect(paletteGroups).toHaveLength(1);
      expect(tileGroups).toHaveLength(1);
    });

    it('rejects POST bucket reads and non-public origins in VpsInternalLoopback', async () => {
      const { VpsInternalLoopback } = await importVpsLoopback();

      let s3Hit = false;
      const loopback = new VpsInternalLoopback({
        config: {
          env: {},
          codeOrigin: 'https://code.vps.test',
          cdnOrigin: 'https://cdn.vps.test',
          mediaCdnOrigin: 'https://cdn.vps.test',
          codeBucket: 'code-pub',
          codePrivateBucket: 'code-priv',
          projectsBucket: 'projects',
          cdnBucket: 'cdn',
          s3InternalEndpoint: 'http://127.0.0.1:3900',
          s3ProviderEndpoint: 'https://s3.vps.test',
          s3Region: 'garage',
          s3Credentials: { accessKeyId: 'k', secretAccessKey: 's' },
          s3PublicReadCredentials: { accessKeyId: 'public-read-fixture', secretAccessKey: 'public-fixture' },
          garageWebEndpoint: null,
          garageWebDomain: '',
        },
        baseFetch: async () => {
          s3Hit = true;
          return new Response('should-not-read', { status: 200 });
        },
        now: () => 1_700_000_000_000,
        devIdp: null,
      });

      const postRes = await loopback.publicReadFetch(
        new Request('https://code.vps.test/palettes/@acme/shop/file.js', { method: 'POST' }),
      );
      expect(postRes.status).toBe(403);
      expect(s3Hit).toBe(false);

      const unknownRes = await loopback.publicReadFetch(
        new Request('https://evil.example.test/palettes/@acme/shop/file.js', { method: 'GET' }),
      );
      expect(unknownRes.status).toBe(403);
    });

    it('verifies VPS deploy scripts have zero legacy namespace markers and Cloudflare wrangler configs stay consistent', () => {
      for (const rel of ['deploy/vps/seed.mjs', 'deploy/vps/bootstrap.mjs', 'deploy/vps/init/entrypoint.mjs']) {
        const abs = path.join(MOSETTA_ROOT, rel);
        if (!fs.existsSync(abs)) continue;
        const text = fs.readFileSync(abs, 'utf8');
        expect(LEGACY_NS_RE.test(text), rel).toBe(false);
        expect(text.includes(LEGACY_DOCS_SITE), rel).toBe(false);
      }

      if (!fs.existsSync(MOSETTA_CLOUD_ROOT)) return;

      const apiWrangler = path.join(MOSETTA_CLOUD_ROOT, 'deploy', 'cloudflare', 'api.wrangler.jsonc');
      if (fs.existsSync(apiWrangler)) {
        const text = fs.readFileSync(apiWrangler, 'utf8');
        expect(text).toContain('"OPERATOR_PERMISSION": "@mosetta/cabinet.operate"');
        expect(text.includes(LEGACY_DOCS_SITE)).toBe(false);
      }

      const platformWrangler = path.join(MOSETTA_CLOUD_ROOT, 'deploy', 'cloudflare', 'platform.wrangler.jsonc');
      if (fs.existsSync(platformWrangler)) {
        const text = fs.readFileSync(platformWrangler, 'utf8');
        expect(text.includes(LEGACY_DOCS_SITE)).toBe(false);
        expect(LEGACY_NS_RE.test(text)).toBe(false);
      }
    });

    it('allows operator (@mosetta/cabinet.operate) to claim @mosetta/cabinet and @mosetta/docs via serveApi while rejecting non-operators', async () => {
      const { apiPaletteProject, serveApi } = await importHostApi();
      const { MemoryRegistry, isPlatformReservedPaletteBrand } = await importTenancy();

      const reg = new MemoryRegistry({
        people: [
          { id: 'u_op', via: 'github', login: 'operator', email: 'op@example.test' },
          { id: 'u_tenant', via: 'github', login: 'tenant', email: 'tenant@example.test' },
        ],
      });
      const cab = await reg.create({
        subdomain: 'cab-site',
        namespace: 'cabinet',
        owner: { id: 'u_op', via: 'github', login: 'operator' },
        status: 'active',
        newcomerLimit: 5,
      });
      const docs = await reg.create({
        subdomain: 'docs-site',
        namespace: 'docs',
        owner: { id: 'u_op', via: 'github', login: 'operator' },
        status: 'active',
        newcomerLimit: 5,
      });
      const acme = await reg.create({
        subdomain: 'acme-site',
        namespace: 'acme',
        owner: { id: 'u_tenant', via: 'github', login: 'tenant' },
        status: 'active',
        newcomerLimit: 5,
      });
      expect(cab.ok && docs.ok && acme.ok).toBe(true);

      const makeRoleHost = (userId, isOp) => {
        const base = makeMockApiHost(reg, { project: 'cabinet', brand: '@mosetta/cabinet', apiPaletteProject });
        const callerOf = async (projectId) => ({
          proof: { kind: 'user', personId: userId, sessionId: 's_1', tokenId: 't_1', expiresAt: Math.floor(Date.now() / 1000) + 3600, via: ['bearer'] },
          person: { id: userId, via: 'github', login: isOp ? 'operator' : 'tenant' },
          current: {
            kind: 'user',
            personId: userId,
            sessionId: 's_1',
            tokenId: 't_1',
            projectId,
            scopeIds: ['*'],
            cacheable: true,
            expiresAtMs: Date.now() + 3600_000,
            may: [
              ...(isOp && projectId === cab.project.id ? [{ projectId, permission: '@mosetta/cabinet.operate', scopeId: '*' }] : []),
              ...(isOp || projectId === acme.project.id
                ? [{ projectId, permission: 'code.edit', scopeId: '*' }, { projectId, permission: 'code.release', scopeId: '*' }]
                : []),
            ],
          },
        });
        return {
          ...base,
          cabinetProjectId: cab.project.id,
          operatorPermission: '@mosetta/cabinet.operate',
          identity: {
            person: async () => ({ id: userId, via: 'github', login: isOp ? 'operator' : 'tenant' }),
            caller: callerOf,
          },
          paletteTarget: async (b, requestedProject) => {
            let allowPlatformReserved = false;
            if (isPlatformReservedPaletteBrand(b) && !(await reg.palette(b))) {
              const c = await callerOf(cab.project.id);
              allowPlatformReserved = c.current.may.some((m) => m.permission === '@mosetta/cabinet.operate');
            }
            const resolved = await apiPaletteProject(reg, b, requestedProject ?? 'cabinet', { allowPlatformReserved });
            return resolved ? { name: `palettes/${b}`, palette: b, project: resolved.namespace, providers: [], requireClean: false } : null;
          },
          ensurePalette: async (b, _perm, opts) => {
            let allowPlatformReserved = false;
            if (isPlatformReservedPaletteBrand(b) && !(await reg.palette(b))) {
              const c = await callerOf(cab.project.id);
              allowPlatformReserved = c.current.may.some((m) => m.permission === '@mosetta/cabinet.operate');
            }
            if (isPlatformReservedPaletteBrand(b) && !(await reg.palette(b)) && !allowPlatformReserved) {
              return { ok: false, code: 'INVALID_BRAND', message: `brand "${b}": reserved by the platform` };
            }
            const proj = (await reg.byNamespace(opts?.project ?? 'cabinet')) ?? (await reg.bySubdomain(opts?.project ?? 'cabinet'));
            const res = await reg.ensurePalette(proj.id, b, opts?.paletteId, { allowPlatformReserved });
            return res.ok ? { ok: true, paletteId: res.palette.id, synced: res.synced } : { ok: false, code: res.code, message: res.message };
          },
        };
      };

      // Non-operator tenant is rejected and no tile_palettes row is created
      const tenantHost = makeRoleHost('u_tenant', false);
      const nonOpRes = await serveApi(
        new Request('https://api.example.test/v1/code/palettes/@mosetta/cabinet/push', {
          method: 'POST',
          headers: { 'x-mosetta-project': 'acme' },
        }),
        tenantHost,
      );
      expect([400, 403]).toContain(nonOpRes.status);
      expect(await reg.palette('@mosetta/cabinet')).toBeNull();

      // Operator succeeds claiming and pushing @mosetta/cabinet -> cabinet and @mosetta/docs -> docs
      const opHost = makeRoleHost('u_op', true);
      const cabRes = await serveApi(
        new Request('https://api.example.test/v1/code/palettes/@mosetta/cabinet/push', {
          method: 'POST',
          headers: { 'x-mosetta-project': 'cabinet' },
        }),
        opHost,
      );
      expect(cabRes.status).toBe(200);
      expect((await reg.palette('@mosetta/cabinet'))?.projectId).toBe(cab.project.id);

      const docsRes = await serveApi(
        new Request('https://api.example.test/v1/code/palettes/@mosetta/docs/push', {
          method: 'POST',
          headers: { 'x-mosetta-project': 'docs' },
        }),
        opHost,
      );
      expect(docsRes.status).toBe(200);
      expect((await reg.palette('@mosetta/docs'))?.projectId).toBe(docs.project.id);

      // Even after @mosetta/docs is registered, a non-operator without code.release on docs cannot push to it
      const postClaimNonOp = await serveApi(
        new Request('https://api.example.test/v1/code/palettes/@mosetta/docs/push', {
          method: 'POST',
          headers: { 'x-mosetta-project': 'docs' },
        }),
        tenantHost,
      );
      expect(postClaimNonOp.status).toBe(403);
    });
  });
});
