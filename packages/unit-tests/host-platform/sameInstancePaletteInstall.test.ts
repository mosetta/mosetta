import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { IRequestExecution } from '../../server/src/FactoryGate';
import { SqlRegistry } from '../../tenancy/src/tenancy';
import { limitActionGrants, projectCapabilityAdmissionOf } from '../../host-platform/src/host/projectCapabilityAdmission';
import { collectorBinding, renderDisabledOf } from '../../host-platform/src/palettes/installedServices';
import {
  resolveSameInstanceCapabilitySource,
  resolveSameInstancePaletteOwner,
} from '../../host-platform/src/palettes/sameInstancePalette';
import { handleExternalTileHosts } from '../../host-platform/src/platform/externalTileHostsHttp';
import { handlePaletteCapabilities } from '../../host-platform/src/platform/paletteCapabilitiesHttp';
import { providersFor } from '../../host-platform/src/platform/provisioning';
import { projectPalettePorts } from '../../host-platform/src/wiring/platformWiringPalettes';
import { creationFixture } from '../platform/platformCreationFixture';

function sri(bytes: string): string {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

function makeReleaseFiles(options: {
  readonly palette: string;
  readonly version: string;
  readonly tile: string;
  readonly actionName: string;
  readonly capabilities: readonly string[];
}): { readonly publicFiles: Map<string, string>; readonly privateFiles: Map<string, string> } {
  const { palette, version, tile, actionName, capabilities } = options;
  const compJs = `export default function ${tile}() { return null; }`;
  const compJson = JSON.stringify({
    id: `${palette}@${version}/${tile}/component`,
    reference: { namespace: palette, name: tile, type: 'component', version },
    assets: [],
    dependencies: [],
    integrity: sri(compJs),
  });
  const srvJs = `export default { actions: [{ name: '${actionName}' }] };`;
  const srvJson = JSON.stringify({
    id: `${palette}@${version}/${tile}/server`,
    reference: { namespace: palette, name: tile, type: 'server', version },
    assets: [],
    dependencies: [],
    integrity: sri(srvJs),
    offers: { actions: [{ name: actionName, capabilities }] },
  });
  const publicManifest = JSON.stringify({
    version: 1,
    pkg: palette,
    release: version,
    entities: [JSON.parse(compJson)],
  });
  const privateManifest = JSON.stringify({
    version: 1,
    pkg: palette,
    release: version,
    entities: [JSON.parse(srvJson)],
  });
  const index = JSON.stringify({
    version: 1,
    palettes: { [palette]: { latest: version, versions: [version], title: palette } },
  });
  const depsIndex = JSON.stringify({ version: 1, entries: {} });
  return {
    publicFiles: new Map([
      ['index.json', index],
      ['deps/index.json', depsIndex],
      [`${palette}@${version}/manifest.json`, publicManifest],
      [`${palette}@${version}/${tile}/${tile}.component.js`, compJs],
      [`${palette}@${version}/${tile}/${tile}.component.json`, compJson],
    ]),
    privateFiles: new Map([
      ['index.json', index],
      [`${palette}@${version}/manifest.json`, privateManifest],
      [`${palette}@${version}/${tile}/${tile}.server.mjs`, srvJs],
      [`${palette}@${version}/${tile}/${tile}.server.json`, srvJson],
    ]),
  };
}

function createCatalogFetch(byUrl: ReadonlyMap<string, string>): typeof fetch {
  return (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const hit = byUrl.get(url);
    if (hit === undefined) return Promise.resolve(new Response(null, { status: 404 }));
    const contentType = url.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/javascript; charset=utf-8';
    return Promise.resolve(new Response(hit, { status: 200, headers: { 'content-type': contentType } }));
  };
}

describe('PM-0119 same-instance palette attachment via palette_attachments', () => {
  it('resolves only canonical trusted same-instance catalogs and rejects third-party or reserved owners', () => {
    const codeBase = 'https://code.mosetta.link/projects/platform/';
    expect(resolveSameInstancePaletteOwner({
      codeBase,
      catalogUrl: 'https://code.mosetta.link/projects/experiments/',
      palette: '@mosetta/experiments',
    })).toBe('experiments');
    expect(resolveSameInstancePaletteOwner({
      codeBase,
      catalogUrl: 'https://code.mosetta.link/projects/telemetry/',
      palette: '@mosetta/telemetry',
    })).toBe('telemetry');
    expect(resolveSameInstancePaletteOwner({
      codeBase,
      catalogUrl: 'https://code.mosetta.link/projects/forge/',
      palette: '@mosetta/forge',
    })).toBe('forge');
    expect(resolveSameInstancePaletteOwner({
      codeBase,
      catalogUrl: 'https://code.mosetta.link/projects/platform/',
      palette: '@mosetta/platform',
    })).toBeNull();
    expect(resolveSameInstancePaletteOwner({
      codeBase,
      catalogUrl: 'https://code.mosetta.link/projects/editor/',
      palette: '@mosetta/editor',
    })).toBeNull();
    expect(resolveSameInstancePaletteOwner({
      codeBase,
      catalogUrl: 'https://code.mosetta.link/projects/experiments/',
      palette: '@mosetta/telemetry',
    })).toBeNull();
    expect(resolveSameInstancePaletteOwner({
      codeBase,
      catalogUrl: 'https://cdn.thirdparty.test/projects/experiments/',
      palette: '@mosetta/experiments',
    })).toBeNull();
    expect(resolveSameInstanceCapabilitySource('ext/same-instance:experiments')).toBe('experiments');
    expect(resolveSameInstanceCapabilitySource('ext/1234-external')).toBe('ext/1234-external');
  });

  it('connects @mosetta/experiments via palette_attachments and preserves database grant (fixes 503 EXPERIMENTS_UNAVAILABLE)', async () => {
    const f = await creationFixture();
    const registry = new SqlRegistry(f.sql);
    const ownerUser = await registry.signIn({ issuer: 'https://auth.test', subject: 'owner-1', login: 'owner' });
    await registry.setProjectLimit(ownerUser, 10);

    const expProj = await registry.create({ subdomain: 'experiments', owner: ownerUser, status: 'active' });
    const siteProj = await registry.create({ subdomain: 'demo-site', owner: ownerUser, status: 'active' });
    if (!expProj.ok || !siteProj.ok) throw new Error('failed to create projects');
    f.db.prepare('UPDATE projects SET ready = 1 WHERE id IN (?, ?)').run(expProj.project.id, siteProj.project.id);
    const ensured = await registry.ensurePalette(expProj.project.id, '@mosetta/experiments', undefined, { allowPlatformReserved: true });
    expect(ensured.ok).toBe(true);

    const codeBase = 'https://code.mosetta.link/projects/platform/';
    const expBase = 'https://code.mosetta.link/projects/experiments/';
    const expPrivBase = 'https://private.mosetta.internal/projects/experiments/';
    const releaseFiles = makeReleaseFiles({
      palette: '@mosetta/experiments',
      version: '0.0.5',
      tile: 'experiments',
      actionName: 'listExperiments',
      capabilities: ['database.read'],
    });
    const urlMap = new Map<string, string>();
    for (const [k, v] of releaseFiles.publicFiles) urlMap.set(`${expBase}${k}`, v);
    for (const [k, v] of releaseFiles.privateFiles) urlMap.set(`${expPrivBase}${k}`, v);
    urlMap.set(`${codeBase}index.json`, JSON.stringify({ version: 1, palettes: {} }));
    const catalogFetch = createCatalogFetch(urlMap);

    const storeTemplate = [
      { name: 'platform-public', store: 'public-code', intent: 'read', connector: { transport: 'web', url: codeBase } },
      { name: 'palette-public', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.link/projects/{subdomain}/' } },
      { name: 'palette-private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.mosetta.internal/projects/{subdomain}/' } },
    ];

    const invalidated: string[] = [];
    const loadSite = async () => (await registry.byId(siteProj.project.id))!;
    const portsForCurrent = async () => {
      const current = await loadSite();
      const providers = providersFor(storeTemplate, current, 'https://demo-site.mosetta.link');
      return {
        current,
        providers,
        ports: projectPalettePorts(
          { registry, invalidatePublicProject: (sub) => invalidated.push(sub) },
          current,
          { providers, codeBase, catalogFetch, storeTemplate },
        ),
      };
    };

    // 1. Inspect release
    const first = await portsForCurrent();
    const inspectRes = await handleExternalTileHosts(
      new Request('https://demo-site.mosetta.link/__mosetta__/distributions/external', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'inspect', url: expBase, palette: '@mosetta/experiments', version: '0.0.5' }),
      }),
      first.ports.externalTileHosts,
      { manage: true, owner: true, publish: true },
    );
    expect(inspectRes.status).toBe(200);
    const inspected = await inspectRes.json() as { integrity: string; actions: readonly { name: string }[] };
    expect(inspected.actions.map((a) => a.name)).toEqual(['listExperiments']);

    // 2. Connect release -> attaches via palette_attachments (NOT project_external_tile_hosts)
    const connectRes = await handleExternalTileHosts(
      new Request('https://demo-site.mosetta.link/__mosetta__/distributions/external', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: expBase, palette: '@mosetta/experiments', version: '0.0.5', integrity: inspected.integrity }),
      }),
      first.ports.externalTileHosts,
      { manage: true, owner: true, publish: true },
    );
    expect(connectRes.status).toBe(201);
    const connectedBody = await connectRes.json() as { host: { id: string; allowServerActions: boolean } };
    expect(connectedBody.host.id).toBe('same-instance:experiments');
    expect(invalidated).toContain('demo-site');

    // Verify SQL state: row in palette_attachments (served_by NULL), 0 rows in project_external_tile_hosts
    const attachedRows = f.db.prepare('SELECT brand, served_by FROM palette_attachments WHERE project_id = ?').all(siteProj.project.id);
    expect(attachedRows).toEqual([{ brand: '@mosetta/experiments', served_by: null }]);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_external_tile_hosts WHERE project_id = ?').get(siteProj.project.id)).toEqual({ n: 0 });

    // 3. Approve server actions via Workbench's standard capabilities + PATCH external flow
    const afterConnect = await portsForCurrent();
    expect(afterConnect.providers.some((p) => p.store === 'private-code' && p.source === 'experiments')).toBe(true);

    const capGet = await handlePaletteCapabilities(
      new Request('https://demo-site.mosetta.link/__mosetta__/distributions/capabilities?palette=%40mosetta%2Fexperiments&version=0.0.5&source=ext%2Fsame-instance%3Aexperiments'),
      afterConnect.ports.paletteCapabilities,
      true,
    );
    expect(capGet.status).toBe(200);
    const capSnapshot = await capGet.json() as { source: string; revision: number };
    expect(capSnapshot.source).toBe('experiments');

    const capPatch = await handlePaletteCapabilities(
      new Request('https://demo-site.mosetta.link/__mosetta__/distributions/capabilities?palette=%40mosetta%2Fexperiments&version=0.0.5&source=ext%2Fsame-instance%3Aexperiments', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: capSnapshot.revision, granted: ['database.read'] }),
      }),
      afterConnect.ports.paletteCapabilities,
      true,
    );
    expect(capPatch.status).toBe(200);

    const afterCap = await portsForCurrent();
    const patchHost = await handleExternalTileHosts(
      new Request('https://demo-site.mosetta.link/__mosetta__/distributions/external', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'same-instance:experiments', allowServerActions: true }),
      }),
      afterCap.ports.externalTileHosts,
      { manage: true, owner: true, publish: true },
    );
    expect(patchHost.status).toBe(200);

    // 4. Admission + grant limiting MUST preserve `database` (fixing 503 EXPERIMENTS_UNAVAILABLE)
    const admit = projectCapabilityAdmissionOf(() => registry.byId(siteProj.project.id));
    const admission = await admit({
      moduleId: '@mosetta/experiments@0.0.5/experiments/server',
      actionName: 'listExperiments',
      source: { store: 'provider-private', path: '@mosetta/experiments@0.0.5/experiments/server', provider: 'experiments' },
      capabilities: ['database.read'],
      endpoint: null,
    });
    expect(admission instanceof Response).toBe(false);
    const fakeDb = { query: vi.fn() } as unknown as IRequestExecution['database'];
    const execution: IRequestExecution = { request: new Request('https://demo-site.mosetta.link/api/server-action'), database: fakeDb };
    const limited = limitActionGrants(execution, admission instanceof Response ? undefined : admission);
    expect(limited instanceof Response).toBe(false);
    expect((limited as IRequestExecution).database).toBe(fakeDb);
  });

  it('enforces explicit actions.invoke consent for same-instance @mosetta/telemetry before admitting actions', async () => {
    const f = await creationFixture();
    const registry = new SqlRegistry(f.sql);
    const ownerUser = await registry.signIn({ issuer: 'https://auth.test', subject: 'owner-2', login: 'owner2' });
    await registry.setProjectLimit(ownerUser, 10);

    const telProj = await registry.create({ subdomain: 'telemetry', owner: ownerUser, status: 'active' });
    const siteProj = await registry.create({ subdomain: 'tel-site', owner: ownerUser, status: 'active' });
    if (!telProj.ok || !siteProj.ok) throw new Error('failed to create projects');
    f.db.prepare('UPDATE projects SET ready = 1 WHERE id IN (?, ?)').run(telProj.project.id, siteProj.project.id);
    await registry.ensurePalette(telProj.project.id, '@mosetta/telemetry', undefined, { allowPlatformReserved: true });

    const codeBase = 'https://code.mosetta.link/projects/platform/';
    const telBase = 'https://code.mosetta.link/projects/telemetry/';
    const telPrivBase = 'https://private.mosetta.internal/projects/telemetry/';
    const releaseFiles = makeReleaseFiles({
      palette: '@mosetta/telemetry',
      version: '0.1.4',
      tile: 'telemetryWorkspace',
      actionName: 'query',
      capabilities: ['actions.invoke'],
    });
    const urlMap = new Map<string, string>();
    for (const [k, v] of releaseFiles.publicFiles) urlMap.set(`${telBase}${k}`, v);
    for (const [k, v] of releaseFiles.privateFiles) urlMap.set(`${telPrivBase}${k}`, v);
    urlMap.set(`${codeBase}index.json`, JSON.stringify({ version: 1, palettes: {} }));
    const catalogFetch = createCatalogFetch(urlMap);
    const storeTemplate = [
      { name: 'platform-public', store: 'public-code', intent: 'read', connector: { transport: 'web', url: codeBase } },
      { name: 'palette-public', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.link/projects/{subdomain}/' } },
      { name: 'palette-private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.mosetta.internal/projects/{subdomain}/' } },
    ];
    const portsForCurrent = async () => {
      const current = (await registry.byId(siteProj.project.id))!;
      const providers = providersFor(storeTemplate, current, 'https://tel-site.mosetta.link');
      return {
        current,
        ports: projectPalettePorts({ registry }, current, { providers, codeBase, catalogFetch, storeTemplate }),
      };
    };

    const initial = await portsForCurrent();
    const inspect = await (await handleExternalTileHosts(
      new Request('https://tel-site.mosetta.link/__mosetta__/distributions/external', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'inspect', url: telBase, palette: '@mosetta/telemetry', version: '0.1.4' }),
      }),
      initial.ports.externalTileHosts,
      { manage: true, owner: true, publish: true },
    )).json() as { integrity: string };

    const connected = await handleExternalTileHosts(
      new Request('https://tel-site.mosetta.link/__mosetta__/distributions/external', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: telBase, palette: '@mosetta/telemetry', version: '0.1.4', integrity: inspect.integrity }),
      }),
      initial.ports.externalTileHosts,
      { manage: true, owner: true, publish: true },
    );
    expect(connected.status).toBe(201);

    // Before consent: PATCH external must fail with 409 CONSENT_REQUIRED, admission must deny 403, renderDisabled must include @mosetta/telemetry
    const beforeConsent = await portsForCurrent();
    expect(renderDisabledOf(beforeConsent.current)).toContain('@mosetta/telemetry');
    const prematurePatch = await handleExternalTileHosts(
      new Request('https://tel-site.mosetta.link/__mosetta__/distributions/external', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'same-instance:telemetry', allowServerActions: true }),
      }),
      beforeConsent.ports.externalTileHosts,
      { manage: true, owner: true, publish: true },
    );
    expect(prematurePatch.status).toBe(409);

    const admit = projectCapabilityAdmissionOf(() => registry.byId(siteProj.project.id));
    const denied = await admit({
      moduleId: '@mosetta/telemetry@0.1.4/telemetryWorkspace/server',
      actionName: 'query',
      source: { store: 'provider-private', path: '@mosetta/telemetry@0.1.4/telemetryWorkspace/server', provider: 'telemetry' },
      capabilities: ['actions.invoke'],
      endpoint: null,
    });
    expect(denied instanceof Response && denied.status).toBe(403);

    // Save capability consent for actions.invoke -> now approved and admitted
    const saveCap = await handlePaletteCapabilities(
      new Request('https://tel-site.mosetta.link/__mosetta__/distributions/capabilities?palette=%40mosetta%2Ftelemetry&version=0.1.4&source=ext%2Fsame-instance%3Atelemetry', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: 0, granted: ['actions.invoke'] }),
      }),
      beforeConsent.ports.paletteCapabilities,
      true,
    );
    expect(saveCap.status).toBe(200);

    const afterConsent = await portsForCurrent();
    expect(renderDisabledOf(afterConsent.current)).not.toContain('@mosetta/telemetry');
    const approveRes = await handleExternalTileHosts(
      new Request('https://tel-site.mosetta.link/__mosetta__/distributions/external', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'same-instance:telemetry', allowServerActions: true }),
      }),
      afterConsent.ports.externalTileHosts,
      { manage: true, owner: true, publish: true },
    );
    expect(approveRes.status).toBe(200);

    const admitted = await admit({
      moduleId: '@mosetta/telemetry@0.1.4/telemetryWorkspace/server',
      actionName: 'query',
      source: { store: 'provider-private', path: '@mosetta/telemetry@0.1.4/telemetryWorkspace/server', provider: 'telemetry' },
      capabilities: ['actions.invoke'],
      endpoint: null,
    });
    expect(admitted instanceof Response).toBe(false);
    // The installed 0.1.4 catalog still uses the original capability name.
    // This mirrors bytes read from JSON, outside the current TypeScript union.
    const legacy = async (version: string, provider: string, capabilities = ['host.outbound']) => admit({
      moduleId: '@mosetta/telemetry@' + version + '/telemetryWorkspace/server',
      actionName: 'query',
      source: { store: 'provider-private', path: 'telemetryWorkspace.server.mjs', provider },
      capabilities: capabilities as NonNullable<Parameters<typeof admit>[0]['capabilities']>,
      endpoint: null,
    });
    expect(await legacy('0.1.4', 'telemetry')).toMatchObject({
      controlled: true, evaluation: { needsOutbound: true, databaseMode: 'none', needsSecrets: false },
    });
    for (const rejected of [
      await legacy('0.1.5', 'telemetry'),
      await legacy('0.1.4', 'other'),
      await legacy('0.1.4', 'telemetry', ['host.outbound', 'admin.api']),
      await legacy('0.1.4', 'telemetry', ['host.outbound', 'unknown']),
    ]) expect(rejected).toMatchObject({ status: 403 });
    expect((admitted as { external: boolean }).external).toBe(false);
  });

  it('uses the same collector for a base URL and a complete server ingestion URL', () => {
    for (const suffix of ['', '/', '/v1/server', '/v1/server/']) {
      const service = collectorBinding({
        TELEMETRY_INGEST_URL: 'http://127.0.0.1:9100' + suffix, TELEMETRY_INGEST_SECRET: 'fixture',
      });
      expect(service?.endpoint).toBe('http://127.0.0.1:9100/v1/palette');
    }
  });
});
