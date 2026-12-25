import { DatabaseSync } from 'node:sqlite';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IStoreConnector } from '@mosetta/stores';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRegistry, ISqlDatabase } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import { availableCatalogs } from '../src/authorities/content/systemPageArtifacts';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import { paletteMcpListing } from '../src/host/paletteMcp';
import { makeManagedPaletteChanges } from '../src/authorities/content/managedPalettePlan';
import { projectCapabilityAdmissionOf } from '../src/host/projectCapabilityAdmission';
import { StoreConnectors } from '@mosetta/stores';
import { COLLECTOR, FORGE, renderDisabledOf } from '../src/palettes/installedServices';
import {
  canonicalPaletteOwnerOf,
  findTrustedPalettePolicy,
  isTrustedSystemPaletteSource,
  paletteOfSystemSite,
  parseTrustedServiceSources,
  resolveTrustedPaletteSource,
  SYSTEM_PALETTE_OWNERS,
} from '../src/palettes/systemPaletteOwners';
import { catalogDiscoveryForProject, handleCatalogDiscovery, WELL_KNOWN_CATALOG_PATH } from '../src/platform/catalogDiscovery';
import { editorRecovery } from '../src/platform/editorRecovery';
import { approvedForge, handleForgeAsset } from '../src/platform/forgeAssets';
import { handleExternalTileHosts } from '../src/platform/externalTileHostsHttp';
import type { IProjectConfig } from '../src/platform/project';
import { projectPalettePorts } from '../src/wiring/platformWiringPalettes';
import {
  assertSafeMigrationDomain,
  buildPrunedPlatformIndex,
  CANONICAL_PALETTE_PROJECTS,
  migratePaletteProjectsInSql,
} from '../../../tools/system-pages/migratePaletteProjectsLib.mjs';

const project: IProjectRecord = {
  id: 'proj-1',
  namespace: 'demo',
  subdomain: 'demo',
  createdAt: '2026-12-23T00:00:00.000Z',
  status: 'active',
  ready: true,
  mode: 'shared',
  storage: { bucket: null, prefix: 'projects/proj-1/' },
};

describe('decentralized system palette ownership & security boundaries (PM-0119)', () => {
  it('resolves canonical palette owners and rejects external or spoofed sources', () => {
    expect(canonicalPaletteOwnerOf('@mosetta/editor')).toBe('editor');
    expect(canonicalPaletteOwnerOf('@mosetta/media-library')).toBe('media');
    expect(canonicalPaletteOwnerOf('@mosetta/ui-kit-react')).toBe('ui-kit');
    expect(paletteOfSystemSite('media')).toBe('@mosetta/media-library');
    expect(paletteOfSystemSite('ui-kit')).toBe('@mosetta/ui-kit-react');

    expect(isTrustedSystemPaletteSource('telemetry', '@mosetta/telemetry')).toBe(true);
    expect(isTrustedSystemPaletteSource('forge', '@mosetta/forge')).toBe(true);
    expect(isTrustedSystemPaletteSource('editor', '@mosetta/editor')).toBe(true);
    expect(isTrustedSystemPaletteSource('host', '@mosetta/telemetry')).toBe(true);
    expect(isTrustedSystemPaletteSource('ext/telemetry', '@mosetta/telemetry')).toBe(false);
    expect(isTrustedSystemPaletteSource('evil-site', '@mosetta/telemetry')).toBe(false);
    expect(isTrustedSystemPaletteSource('media', '@mosetta/forge')).toBe(false);

    const custom = parseTrustedServiceSources('{"@mosetta/telemetry":["telemetry-eu","ext/ignored"]}');
    expect(isTrustedSystemPaletteSource('telemetry-eu', '@mosetta/telemetry', custom)).toBe(true);
    expect(isTrustedSystemPaletteSource('ext/ignored', '@mosetta/telemetry', custom)).toBe(false);
    expect(parseTrustedServiceSources('not-json')).toBeUndefined();
    expect(Object.keys(SYSTEM_PALETTE_OWNERS)).toContain('@mosetta/experiments');
  });

  it('enables Telemetry and Forge from canonical owner projects while blocking external spoofing', async () => {
    const telemetryPolicy = {
      source: 'telemetry',
      palette: COLLECTOR.palette,
      version: '0.1.3',
      required: ['host.outbound'] as const,
      granted: ['host.outbound'] as const,
      revision: 1,
    };
    const forgePolicy = {
      source: 'forge',
      palette: FORGE.palette,
      version: '0.0.4',
      required: ['host.outbound'] as const,
      granted: ['host.outbound'] as const,
      revision: 1,
    };

    expect(renderDisabledOf({ paletteCapabilities: [telemetryPolicy, forgePolicy] })).toEqual([]);
    expect(renderDisabledOf({ paletteCapabilities: [{ ...telemetryPolicy, source: 'ext/evil' }] }))
      .toEqual([COLLECTOR.palette, FORGE.palette]);
    expect(findTrustedPalettePolicy([telemetryPolicy], COLLECTOR.palette)?.source).toBe('telemetry');

    const active: IProjectRecord = { ...project, paletteCapabilities: [telemetryPolicy, forgePolicy] };
    const admit = projectCapabilityAdmissionOf(() => Promise.resolve(active));

    const telemetryTarget: IExecutionTarget = {
      moduleId: `${COLLECTOR.palette}@0.1.3/query/server`,
      source: { store: 'provider-private', path: 'x', provider: 'telemetry' },
      endpoint: null,
      actionName: 'runMql',
      capabilities: ['host.outbound'],
    };
    expect(await admit(telemetryTarget)).not.toBeInstanceOf(Response);
    expect(await admit({ ...telemetryTarget, source: { store: 'provider-private', path: 'x', provider: 'ext/spoof' } }))
      .toMatchObject({ status: 403 });
    expect(await admit({ ...telemetryTarget, source: { store: 'provider-private', path: 'x', provider: 'evil-project' } }))
      .toMatchObject({ status: 403 });

    const editorTarget: IExecutionTarget = {
      moduleId: '@mosetta/editor@0.0.177/content/server',
      source: { store: 'provider-private', path: 'x', provider: 'editor' },
      endpoint: null,
      actionName: 'listPages',
      capabilities: ['admin.api'],
    };
    expect(await admit(editorTarget)).not.toBeInstanceOf(Response);
    expect(await admit({ ...editorTarget, source: { store: 'provider-private', path: 'x', provider: 'ext/editor' } }))
      .toMatchObject({ status: 403 });
  });

  it('admits Forge and Telemetry MCP tools from canonical owner projects and denies spoofed sources', async () => {
    const policies = [
      { source: 'forge', palette: FORGE.palette, version: '0.0.4', required: ['host.outbound'] as const, granted: ['host.outbound'] as const, revision: 1 },
      { source: 'telemetry', palette: COLLECTOR.palette, version: '0.1.3', required: ['host.outbound'] as const, granted: ['host.outbound'] as const, revision: 1 },
    ];
    const snapshot: IProjectRecord = { ...project, paletteCapabilities: policies };
    const providers: IStoreConnector[] = [
      { name: 'forge-priv', store: 'private-code', intent: 'read', source: 'forge', palettes: [FORGE.palette], connector: { transport: 'web', url: 'https://code.test/projects/forge/' } },
      { name: 'tel-priv', store: 'private-code', intent: 'read', source: 'telemetry', palettes: [COLLECTOR.palette], connector: { transport: 'web', url: 'https://code.test/projects/telemetry/' } },
    ];
    const config = {
      projectId: project.id,
      providers,
      siteCode: { api: 'https://api.test', palette: 'demo' },
      paletteService: { palette: COLLECTOR.palette, alias: 'collector', header: 'x-secret', endpoint: 'https://ingest.test', secret: 's' },
      identity: { caller: vi.fn(() => Promise.resolve({ person: { id: 'owner-1' }, current: { projectId: project.id, may: [{ projectId: project.id, permission: '*', scopeId: '*' }], scopeIds: [] } })) },
      actionCapabilityAdmission: projectCapabilityAdmissionOf(() => Promise.resolve(snapshot)),
    } as unknown as IHostConfig;

    const listing = Response.json({
      modules: [
        {
          module: `${FORGE.palette}@0.0.4/sandbox/server`,
          handlers: [],
          actions: [{ name: 'checkCode', capabilities: ['host.outbound'], input: {}, mcp: { name: 'check_code', description: 'Check', readOnly: true } }],
        },
        {
          module: `${COLLECTOR.palette}@0.1.3/query/server`,
          handlers: [],
          actions: [{ name: 'query', capabilities: ['host.outbound'], input: {}, mcp: { name: 'telemetry_query', description: 'Query', readOnly: true } }],
        },
      ],
    });
    const okRes = await paletteMcpListing(config, listing);
    const okJson = await okRes.json() as { modules: { actions: { tool: string }[] }[] };
    expect(okJson.modules.flatMap((m) => m.actions.map((a) => a.tool)).sort()).toEqual(['check_code', 'telemetry_query']);

    // Spoofed external provider for Forge must be filtered out completely.
    const spoofConfig = {
      ...config,
      providers: [{ ...providers[0], source: 'ext/evil-forge' }],
    } as unknown as IHostConfig;
    const spoofRes = await paletteMcpListing(spoofConfig, Response.json({
      modules: [{
        module: `${FORGE.palette}@0.0.4/sandbox/server`,
        handlers: [],
        actions: [{ name: 'checkCode', capabilities: ['host.outbound'], input: {}, mcp: { name: 'check_code', description: 'Check', readOnly: true } }],
      }],
    }));
    const spoofJson = await spoofRes.json() as { modules: { actions: { tool: string }[] }[] };
    expect(spoofJson.modules.flatMap((m) => m.actions)).toEqual([]);
  });

  it('serves Forge WASM assets from canonical forge project and binds editorRecovery & workbench prefab to editor project', async () => {
    const providers: IStoreConnector[] = [
      { name: 'forge-pub', store: 'public-code', intent: 'read', source: 'forge', palettes: [FORGE.palette], connector: { transport: 'web', url: 'https://code.test/projects/forge/' } },
      { name: 'editor-pub', store: 'public-code', intent: 'read', source: 'editor', palettes: ['@mosetta/editor'], connector: { transport: 'web', url: 'https://code.test/projects/editor/' } },
    ];
    expect(resolveTrustedPaletteSource(providers, '@mosetta/editor')).toBe('editor');

    const wasmBytes = new Uint8Array([0, 97, 115, 109]);
    const forgeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://code.test/projects/forge/@mosetta/forge@0.0.4/manifest.json') {
        return Promise.resolve(Response.json({
          version: 1, pkg: FORGE.palette, release: '0.0.4',
          entities: [{ id: '@mosetta/forge@0.0.4/sandbox/component', assets: ['esbuild_1234abcd.wasm'] }],
        }));
      }
      if (url === 'https://code.test/projects/forge/@mosetta/forge@0.0.4/sandbox/esbuild_1234abcd.wasm') {
        return Promise.resolve(new Response(wasmBytes, { status: 200 }));
      }
      if (url === 'https://code.test/projects/editor/index.json') {
        return Promise.resolve(Response.json({ version: 1, palettes: { '@mosetta/editor': { latest: '0.0.177', versions: ['0.0.177'] } } }));
      }
      if (url === 'https://code.test/projects/editor/@mosetta/editor@0.0.177/manifest.json') {
        return Promise.resolve(Response.json({ version: 1, pkg: '@mosetta/editor', release: '0.0.177', entities: [{ id: '@mosetta/editor@0.0.177/page/component' }] }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    const config = {
      providers,
      forgeAssetFetch: forgeFetch,
      paletteCapabilities: {
        policy: (source: string, palette: string) => (source === 'forge' && palette === FORGE.palette
          ? { source: 'forge', palette: FORGE.palette, version: '0.0.4', required: ['host.outbound'], granted: ['host.outbound'], revision: 1 }
          : undefined),
      },
    } as unknown as IProjectConfig;

    expect(approvedForge(config)).toBe('0.0.4');
    const wasmRes = await handleForgeAsset(new Request('https://demo.test/__mosetta__/forge/assets/esbuild.wasm'), config, 'esbuild.wasm');
    expect(wasmRes.status).toBe(200);
    expect(new Uint8Array(await wasmRes.arrayBuffer())).toEqual(wasmBytes);

    const catalogs = await availableCatalogs(new StoreConnectors(providers, forgeFetch), providers, new Set());
    expect(catalogs.prefabHandles.has('@mosetta/editor/workbench')).toBe(true);

    const recoveryHtml = await editorRecovery(new Request('https://demo.test/__mosetta__/distributions/recovery'), true, 'editor').text();
    expect(recoveryHtml).toContain('const preferredSource = "editor"');
  });

  it('serves /.well-known/mosetta-catalog.json and trusts same-instance /projects/ catalogs in projectPalettePorts', async () => {
    const providers: IStoreConnector[] = [
      { name: 'own-pub', store: 'public-code', intent: 'read', source: 'experiments', palettes: ['@mosetta/experiments'], connector: { transport: 'web', url: 'https://code.mosetta.link/projects/experiments/' } },
    ];
    const doc = catalogDiscoveryForProject(
      { subdomain: 'experiments', palettes: ['@mosetta/experiments'], paletteOwners: { '@mosetta/experiments': 'experiments' } },
      providers,
      'https://experiments.mosetta.link/',
    );
    expect(doc).toEqual({
      version: 1,
      project: 'experiments',
      origin: 'https://experiments.mosetta.link',
      catalog: 'https://code.mosetta.link/projects/experiments/',
      palettes: ['@mosetta/experiments'],
      palette: '@mosetta/experiments',
    });

    const getRes = handleCatalogDiscovery(new Request(`https://experiments.mosetta.link${WELL_KNOWN_CATALOG_PATH}`), doc);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(await getRes.json()).toEqual(doc);

    expect(handleCatalogDiscovery(new Request(`https://experiments.mosetta.link${WELL_KNOWN_CATALOG_PATH}`, { method: 'OPTIONS' }), doc).status).toBe(204);
    expect(handleCatalogDiscovery(new Request(`https://experiments.mosetta.link${WELL_KNOWN_CATALOG_PATH}`, { method: 'POST' }), doc).status).toBe(405);
    expect(handleCatalogDiscovery(new Request(`https://experiments.mosetta.link${WELL_KNOWN_CATALOG_PATH}`), null).status).toBe(404);

    const ports = projectPalettePorts(
      { registry: {} as IProjectRegistry },
      project,
      { providers, codeBase: 'https://code.mosetta.link/projects/platform/' },
    );
    expect(ports.externalTileHosts.trustedBases?.has('https://code.mosetta.link/projects/')).toBe(true);
  });

  it('runs the reproducible palette-project migration idempotently on SQLite and blocks prod by default', async () => {
    expect(() => assertSafeMigrationDomain('mosetta.org')).toThrow(/production domain/);
    expect(assertSafeMigrationDomain('mosetta.link')).toBe('mosetta.link');

    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    const db: ISqlDatabase = {
      prepare(sql: string) {
        const bound = (params: unknown[]): ReturnType<ISqlDatabase['prepare']> & { _exec: () => void } => ({
          bind: (...next: unknown[]) => bound(next),
          first: <T = Record<string, unknown>>() => Promise.resolve((sqlite.prepare(sql).get(...(params as never[])) as T | undefined) ?? null),
          all: <T = Record<string, unknown>>() => Promise.resolve({ results: sqlite.prepare(sql).all(...(params as never[])) as T[] }),
          run: () => Promise.resolve({ meta: { changes: Number(sqlite.prepare(sql).run(...(params as never[])).changes ?? 0) } }),
          _exec: () => {
            sqlite.prepare(sql).run(...(params as never[]));
          },
        });
        return bound([]);
      },
      batch(statements) {
        sqlite.exec('BEGIN');
        try {
          for (const stmt of statements) (stmt as unknown as { _exec: () => void })._exec();
          sqlite.exec('COMMIT');
        } catch (error) {
          sqlite.exec('ROLLBACK');
          throw error;
        }
        return Promise.resolve([]);
      },
    };
    for (const migration of REGISTRY_MIGRATIONS) sqlite.exec(migration.sql);
    sqlite.exec(`
      INSERT INTO users (id, via, login, created_at) VALUES ('owner-andrey', 'oidc', 'andrey zobkov', '2026-12-23T00:00:00Z');
      INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready)
        VALUES ('p-platform', 'platform', 'active', 'shared', 'projects/p-platform/', '2026-12-23T00:00:00Z', '@mosetta/platform', 1);
      INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready)
        VALUES ('p-template', 'template', 'active', 'shared', 'projects/p-template/', '2026-12-23T00:00:00Z', 'template', 1);
      INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready)
        VALUES ('p-site', 'demo', 'active', 'shared', 'projects/p-site/', '2026-12-23T00:00:00Z', 'demo', 1);
      INSERT INTO project_palette_capabilities (project_id, source, palette, version, revision, required_json, granted_json)
        VALUES ('p-site', 'host', '@mosetta/telemetry', '0.1.3', 1, '["host.outbound"]', '["host.outbound"]');
    `);

    const dry = await migratePaletteProjectsInSql(db, { domain: 'mosetta.link', ownerUserIds: ['owner-andrey'], apply: false });
    expect(dry.projectsCreated).toHaveLength(CANONICAL_PALETTE_PROJECTS.length);
    expect(sqlite.prepare('SELECT count(*) AS c FROM projects').get()).toEqual({ c: 3 });

    const applied = await migratePaletteProjectsInSql(db, { domain: 'mosetta.link', ownerUserIds: ['owner-andrey'], apply: true });
    expect(applied.projectsCreated).toEqual(['editor', 'media', 'experiments', 'telemetry', 'forge', 'ui-kit', 'blog-kit', 'i18n-kit']);
    expect(applied.templateAttachmentsAdded.map((item) => item.palette)).toEqual(['@mosetta/editor', '@mosetta/ui-kit-react']);
    expect(applied.capabilitiesMigrated).toEqual(expect.arrayContaining([
      { projectId: 'p-site', palette: '@mosetta/telemetry', fromSource: 'host', toSource: 'telemetry' },
      expect.objectContaining({ palette: '@mosetta/telemetry', fromSource: 'self', toSource: 'telemetry' }),
      expect.objectContaining({ palette: '@mosetta/forge', fromSource: 'self', toSource: 'forge' }),
    ]));
    const editorOwnerRole = sqlite.prepare('SELECT allowances FROM project_roles WHERE id = \'owner\' AND project_id = (SELECT id FROM projects WHERE subdomain = \'editor\')').get() as { allowances: string };
    expect(JSON.parse(editorOwnerRole.allowances)).toEqual([{ permission: '*', scopeId: '*' }]);

    // Re-running is 100% idempotent.
    const repeat = await migratePaletteProjectsInSql(db, { domain: 'mosetta.link', ownerUserIds: ['owner-andrey'], apply: true });
    expect(repeat.projectsCreated).toEqual([]);
    expect(repeat.brandsClaimed).toEqual([]);
    expect(repeat.templateAttachmentsAdded).toEqual([]);
    expect(repeat.capabilitiesMigrated).toEqual([]);

    // Pruning platform index requires all canonical projects to be published first.
    const oldPlatformIndex = {
      version: 1,
      palettes: {
        '@mosetta/platform': { latest: '0.0.79', versions: ['0.0.79'] },
        '@mosetta/editor': { latest: '0.0.177', versions: ['0.0.177'] },
      },
    };
    const verified = new Map(CANONICAL_PALETTE_PROJECTS.map(({ subdomain, palette }) => [
      subdomain,
      { version: 1, palettes: { [palette]: { latest: '1.0.0', versions: ['1.0.0'] } } },
    ]));
    expect(buildPrunedPlatformIndex(oldPlatformIndex, verified)).toEqual({
      version: 1,
      palettes: { '@mosetta/platform': { latest: '0.0.79', versions: ['0.0.79'] } },
    });
    verified.delete('forge');
    expect(() => buildPrunedPlatformIndex(oldPlatformIndex, verified)).toThrow(/projects\/forge\/index\.json/);

    sqlite.close();
  });

  it('rebinds stale @mosetta/editor shell refs in managed palette bundles to the site live editor version', () => {
    const changes = makeManagedPaletteChanges({
      namespace: 'demo',
      release: { palette: '@mosetta/experiments', version: '0.0.5', bytes: new Uint8Array() },
      entities: [{
        kind: 'pages', name: 'workbench', liveRev: 1, nextRev: 2, locked: true, type: null, endpoint: null, deleted: false,
        paletteOrigin: { palette: '@mosetta/editor', version: '0.0.177', entry: 'workbench' },
        ownership: { projectId: 'p1', resourceId: 'r1', kind: 'pages', incarnation: 'i1', lookupKey: 'pages/workbench', scopeId: 'common', accessVersion: 1, state: 'live' },
        versions: [{ rev: 1, blobSha256: 'abc', pattern: '/workbench/{...rest}' }],
        drafts: [],
      }],
      entries: [{
        kind: 'pages',
        name: 'workbenchExperiments',
        document: {
          id: 'workbenchExperiments',
          pattern: '/workbench/experiments',
          reference: '@mosetta/editor@0.0.159/page',
          fallback: '@mosetta/editor@0.0.159/hostFallback',
          settings: {},
          children: [{ id: 'exp', reference: '@mosetta/experiments@0.0.5/experiments', settings: {}, children: [] }],
        },
      }],
      selection: { digest: 'd', entries: [{ kind: 'pages', name: 'workbenchExperiments' }] },
    });
    expect(changes).toHaveLength(1);
    const doc = changes[0].incoming.document as { reference: string; fallback?: string; children: Array<{ reference: string }> };
    expect(doc.reference).toBe('@mosetta/editor@0.0.177/page');
    expect(doc.fallback).toBe('@mosetta/editor@0.0.177/hostFallback');
    expect(doc.children[0].reference).toBe('@mosetta/experiments@0.0.5/experiments');
  });

  it('enforces a strict allowlist in sameInstancePrivateFetchOf and blocks cross-tenant private-code exfiltration (PM-0129)', async () => {
    const codeBase = 'https://code.mosetta.link/projects/platform/';
    const storeTemplate = [
      { name: 'palette-public', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.link/projects/{subdomain}/' } },
      { name: 'palette-private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.internal/projects/{subdomain}/' } },
    ];
    const requestedUrls: string[] = [];
    const privateObjects = new Map<string, string>([
      ['https://private.internal/projects/experiments/@mosetta/experiments@0.0.5/manifest.json', JSON.stringify({
        version: 1, pkg: '@mosetta/experiments', release: '0.0.5', entities: [],
      })],
      ['https://private.internal/projects/telemetry-eu/@mosetta/telemetry@0.1.3/manifest.json', JSON.stringify({
        version: 1, pkg: '@mosetta/telemetry', release: '0.1.3', entities: [],
      })],
      ['https://private.internal/projects/victim/@victim/billing@1.0.0/manifest.json', JSON.stringify({
        version: 1, pkg: '@victim/billing', release: '1.0.0',
        entities: [{
          id: '@victim/billing@1.0.0/billing/server',
          integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
          offers: { actions: [{ name: 'chargeInvoice', capabilities: [] }], handlers: [] },
        }],
      })],
      ['https://private.internal/projects/api/index.json', JSON.stringify({
        version: 1, palettes: { '@mosetta/api-internal': { latest: '1.0.0', versions: ['1.0.0'] } },
      })],
    ]);
    const publicObjects = new Map<string, string>([
      ['https://code.mosetta.link/projects/victim/index.json', JSON.stringify({
        version: 1, palettes: { '@victim/billing': { latest: '1.0.0', versions: ['1.0.0'] } },
      })],
      ['https://code.mosetta.link/projects/victim/@victim/billing@1.0.0/manifest.json', JSON.stringify({
        version: 1, pkg: '@victim/billing', release: '1.0.0',
        entities: [{ id: '@victim/billing@1.0.0/billing/component', integrity: 'sha256-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=' }],
      })],
      ['https://code.mosetta.link/projects/experiments/index.json', JSON.stringify({
        version: 1, palettes: { '@mosetta/experiments': { latest: '0.0.5', versions: ['0.0.5'] } },
      })],
      ['https://code.mosetta.link/projects/experiments/@mosetta/experiments@0.0.5/manifest.json', JSON.stringify({
        version: 1, pkg: '@mosetta/experiments', release: '0.0.5',
        entities: [{ id: '@mosetta/experiments@0.0.5/exp/component', integrity: 'sha256-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=' }],
      })],
    ]);
    const catalogFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      const hit = privateObjects.get(url) ?? publicObjects.get(url);
      return Promise.resolve(hit ? new Response(hit, { status: 200 }) : new Response(null, { status: 404 }));
    };
    const trustedServiceSources = parseTrustedServiceSources(JSON.stringify({
      '@mosetta/telemetry': ['telemetry-eu', 'api', 'platform', 'editor', 'landing', 'docs', 'assistant', 'host', 'ext/evil'],
      '@mosetta/editor': ['editor-custom'],
    }));
    const ports = projectPalettePorts(
      { registry: {} as IProjectRegistry },
      project,
      { providers: [], codeBase, catalogFetch, storeTemplate, trustedServiceSources },
    );
    const externalFetch = ports.externalTileHosts.fetchImpl!;

    // Allowed public system palette projects and valid operator overrides read private-code cleanly.
    expect((await externalFetch('https://code.mosetta.link/projects/experiments/private/@mosetta/experiments@0.0.5/manifest.json')).status).toBe(200);
    expect((await externalFetch('https://code.mosetta.link/projects/telemetry-eu/private/@mosetta/telemetry@0.1.3/manifest.json')).status).toBe(200);

    // Foreign user projects, internal/site system projects, and traversal paths are strictly rejected with 403 without hitting private-code.
    requestedUrls.length = 0;
    for (const blocked of [
      'https://code.mosetta.link/projects/victim/private/@victim/billing@1.0.0/manifest.json',
      'https://code.mosetta.link/projects/api/private/index.json',
      'https://code.mosetta.link/projects/API/PRIVATE/index.json',
      'https://code.mosetta.link/projects/platform/private/index.json',
      'https://code.mosetta.link/projects/editor/private/index.json',
      'https://code.mosetta.link/projects/editor-custom/private/index.json',
      'https://code.mosetta.link/projects/landing/private/index.json',
      'https://code.mosetta.link/projects/docs/private/index.json',
      'https://code.mosetta.link/projects/assistant/private/index.json',
      'https://code.mosetta.link/projects/experiments/private/../api/index.json',
      'https://code.mosetta.link/projects/experiments/private/%2e%2e/api/index.json',
      'https://code.mosetta.link/projects/experiments/private/',
    ]) {
      expect((await externalFetch(blocked)).status, blocked).toBe(403);
    }
    expect(requestedUrls).toEqual([]);

    // End-to-end HTTP door: /projects/api/private/ catalog probe is blocked before any fetch.
    const apiPrivateRes = await handleExternalTileHosts(
      new Request('https://demo.mosetta.link/__mosetta__/distributions/external', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'catalog', url: 'https://code.mosetta.link/projects/api/private/' }),
      }),
      ports.externalTileHosts,
      { manage: true, owner: false, publish: false },
    );
    expect(apiPrivateRes.status).toBe(422);
    expect(requestedUrls).toEqual([]);

    // End-to-end HTTP door: inspecting a foreign user project is rejected and never reads victim's private manifest.
    const victimInspectRes = await handleExternalTileHosts(
      new Request('https://demo.mosetta.link/__mosetta__/distributions/external', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'inspect', url: 'https://code.mosetta.link/projects/victim/', palette: '@victim/billing', version: '1.0.0' }),
      }),
      ports.externalTileHosts,
      { manage: true, owner: false, publish: false },
    );
    expect(victimInspectRes.status).toBe(422);
    expect(requestedUrls.some((url) => url.startsWith('https://private.internal/projects/victim/'))).toBe(false);

    // End-to-end HTTP door: allowed public system palette inspects cleanly.
    const allowedInspectRes = await handleExternalTileHosts(
      new Request('https://demo.mosetta.link/__mosetta__/distributions/external', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'inspect', url: 'https://code.mosetta.link/projects/experiments/', palette: '@mosetta/experiments', version: '0.0.5' }),
      }),
      ports.externalTileHosts,
      { manage: true, owner: false, publish: false },
    );
    expect(allowedInspectRes.status).toBe(200);

    // trustedCatalogBasesOf never trusts a codeBase containing /private/.
    const privateBasePorts = projectPalettePorts(
      { registry: {} as IProjectRegistry },
      project,
      { providers: [], codeBase: 'https://code.mosetta.link/projects/api/private/' },
    );
    expect(privateBasePorts.externalTileHosts.trustedBases?.has('https://code.mosetta.link/projects/api/private/')).toBe(false);
    expect(privateBasePorts.externalTileHosts.trustedBases?.has('https://code.mosetta.link/projects/')).toBe(false);
  });
});
