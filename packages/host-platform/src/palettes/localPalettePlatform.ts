import type { IDisabledExtension } from '@mosetta/core/internal';
import type { IModuleDescriptor } from '@mosetta/content';
import { databaseOf } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { publicBaseOf } from '@mosetta/stores';
import type { ConnectorHandle, IStoreConnector } from '@mosetta/stores';
import { REGISTRY_MIGRATIONS, SqlRegistry } from '@mosetta/tenancy';
import type { IExternalTileHostRecord, IProjectMcpOverride } from '@mosetta/tenancy';
import { HostPlatformUnavailableError } from '../errors';
import { crossOrigin } from '../host/gateKeeper';
import { projectCapabilityAdmissionOf } from '../host/projectCapabilityAdmission';
import type { TProjectCapabilityAdmission } from '../host/projectCapabilityAdmission';
import { EXTERNAL_TILE_HOSTS_PATH, handleExternalTileHosts } from '../platform/externalTileHostsHttp';
import type { IExternalTileHostsHere } from '../platform/externalTileHostsHttp';
import { editorRecovery, RECOVERY_PATH } from '../platform/editorRecovery';
import { handlePaletteCapabilities, PALETTE_CAPABILITIES_PATH, paletteReleaseNeedsConsent } from '../platform/paletteCapabilitiesHttp';
import { handlePaletteExtensions, PALETTE_EXTENSIONS_PATH } from '../platform/paletteExtensionsHttp';
import { handlePaletteServerVersions, PALETTE_SERVER_VERSIONS_PATH } from '../platform/paletteServerVersionsHttp';
import { handleProjectMcpCatalog, handleProjectMcpOverrides, MCP_CATALOG_PATH, MCP_OVERRIDES_PATH } from '../platform/projectMcpHttp';
import { DISTRIBUTIONS_PATH, handlePalettesSwitch } from '../platform/palettesSwitch';
import { palettesKeyOf, platformDistributionsOf } from '../platform/provisioningStores';
import { renderDisabledOf } from './installedServices';
import { projectPalettePorts } from '../wiring/platformWiringPalettes';
import { EXTERNAL_CODE_PATH, externalCatalogFetch, externalCodeProviders, serveExternalCode } from './externalCodeStore';
import { enrichDescriptorsWithSettings, loadMergedPublicDescriptors } from './storeCatalogReader';

export { DISTRIBUTIONS_PATH } from '../platform/palettesSwitch';
export { EXTERNAL_CODE_PATH } from './externalCodeStore';
export { limitActionGrants } from '../host/projectCapabilityAdmission';
export { evaluateCapabilities } from '../host/actionCapabilities';
export type { IExternalCatalogRelease } from './externalCatalog';
export type { IExternalTileHostRecord } from '@mosetta/tenancy';

const PROJECT_ID = 'dev';
const VALIDATION_ORIGIN = 'https://content-validation.invalid';

export type TLocalManagedPalettePages = Pick<IExternalTileHostsHere, 'reviewPages' | 'installPages' | 'connectPages' | 'upgradePages'>;

export interface ILocalPaletteRequest {
  readonly providers: readonly IStoreConnector[];
  readonly catalogFetch: typeof fetch;
  readonly paletteKey: string;
  readonly disabled: readonly string[];
  readonly disabledExtensions: readonly IDisabledExtension[];
  readonly mcpOverrides: readonly IProjectMcpOverride[];
  readonly retiredPaletteVersions: readonly string[];
  readonly renderDisabled: readonly string[];
  readonly admit: TProjectCapabilityAdmission;
  nativePolicy(palette: string, version: string): Promise<{ serverAllowed: boolean; needsConsent: boolean }>;
  serve(request: Request, editor: boolean, pages?: TLocalManagedPalettePages): Promise<Response | null>;
}

export interface ILocalPalettePlatform {
  descriptors(refs?: readonly string[]): Promise<readonly IModuleDescriptor[]>;
  request(origin: string, providers: readonly IStoreConnector[], fetchImpl: typeof fetch): Promise<ILocalPaletteRequest>;
  serialize(run: () => Promise<Response | null>): Promise<Response | null>;
}

export function isLocalPaletteRoute(pathname: string): boolean {
  return pathname === RECOVERY_PATH || pathname === DISTRIBUTIONS_PATH
    || pathname === EXTERNAL_TILE_HOSTS_PATH
    || pathname === PALETTE_CAPABILITIES_PATH
    || pathname === PALETTE_EXTENSIONS_PATH
    || pathname === PALETTE_SERVER_VERSIONS_PATH
    || pathname === MCP_CATALOG_PATH
    || pathname === MCP_OVERRIDES_PATH
    || pathname.startsWith(EXTERNAL_CODE_PATH);
}

function filterManifestAction(action: Record<string, unknown>, offPoints: ReadonlySet<string>): Record<string, unknown> {
  const provides = action.provides;
  if (!Array.isArray(provides)) return action;
  const kept = (provides as readonly unknown[]).filter((p): p is string => typeof p === 'string' && !offPoints.has(p));
  const next = { ...action };
  if (kept.length) next.provides = kept;
  else delete next.provides;
  return next;
}

function stripDisabledExtensionsFromManifest(body: unknown, disabled: readonly { readonly palette: string; readonly kind: string; readonly name: string }[]): unknown {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { entities?: unknown }).entities)) return body;
  const manifest = body as { pkg?: string; entities: readonly Record<string, unknown>[] };
  const pkg = manifest.pkg;
  if (!pkg) return body;
  const offSlots = new Set(disabled.filter((d) => d.palette === pkg && d.kind === 'slot').map((d) => d.name));
  const offPoints = new Set(disabled.filter((d) => d.palette === pkg && d.kind === 'point').map((d) => d.name));
  if (!offSlots.size && !offPoints.size) return body;
  const entities = manifest.entities.map((entity) => {
    let next = entity;
    const extSlot = next.extendsSlot as { target?: string } | undefined;
    if (extSlot?.target && offSlots.has(extSlot.target)) {
      const rest = { ...next };
      delete rest.extendsSlot;
      next = rest;
    }
    const offers = next.offers as { actions?: readonly Record<string, unknown>[] } | undefined;
    if (offPoints.size && Array.isArray(offers?.actions)) {
      next = { ...next, offers: { ...offers, actions: offers.actions.map((action) => filterManifestAction(action, offPoints)) } };
    }
    return next;
  });
  return { ...manifest, entities };
}

function localExtensionFilteredFetch(
  baseFetch: typeof fetch,
  disabled: readonly { readonly palette: string; readonly kind: string; readonly name: string }[] | undefined,
): typeof fetch {
  if (!disabled?.length) return baseFetch;
  return async (input, init) => {
    const response = await baseFetch(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!response.ok || !url.split('?', 1)[0].endsWith('/manifest.json')) return response;
    const raw: unknown = await response.json().catch(() => null);
    if (!raw) return response;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return new Response(JSON.stringify(stripDisabledExtensionsFromManifest(raw, disabled)), {
      status: response.status,
      headers,
    });
  };
}

export function localPaletteAssetBase(host: IExternalTileHostRecord, origin: string): string | undefined {
  if (!host.pin) return undefined;
  const connector = externalCodeProviders({ externalTileHosts: [host] }, origin)[0]?.connector;
  return connector?.transport === 'web' ? connector.url : undefined;
}

interface ILocalRouteContext {
  readonly origin: string;
  readonly providers: readonly IStoreConnector[];
  readonly composed: readonly IStoreConnector[];
  readonly project: NonNullable<Awaited<ReturnType<SqlRegistry['byId']>>>;
  readonly registry: SqlRegistry;
  readonly ports: ReturnType<typeof projectPalettePorts>;
  readonly mirror: ConnectorHandle;
  readonly fetchImpl: typeof fetch;
}

function serveLocalMcpRoute(request: Request, pathname: string, ctx: ILocalRouteContext): Promise<Response> {
  const mcpHere = {
    endpointUrl: `${ctx.origin}/mcp`,
    providers: ctx.composed,
    disabledDistributions: ctx.project.disabledDistributions ?? [],
    disabledExtensions: ctx.project.disabledExtensions ?? [],
    mcpOverrides: ctx.project.mcpOverrides ?? [],
    paletteCapabilities: ctx.project.paletteCapabilities ?? [],
    externalTileHosts: ctx.project.externalTileHosts ?? [],
    setOverride: (input: Parameters<typeof ctx.registry.mcpOverrides.set>[1]) => ctx.registry.mcpOverrides.set(PROJECT_ID, input),
  };
  return pathname === MCP_OVERRIDES_PATH
    ? handleProjectMcpOverrides(request, mcpHere, true)
    : handleProjectMcpCatalog(request, mcpHere, { canManage: true });
}

function serveLocalDistributionsRoute(request: Request, ctx: ILocalRouteContext): Promise<Response> {
  return handlePalettesSwitch(request, {
    disabled: ctx.project.disabledDistributions ?? [],
    known: async () => {
      const base = publicBaseOf(ctx.providers);
      const reply = await ctx.fetchImpl(new URL('index.json', base));
      if (!reply.ok) {
        await reply.body?.cancel();
        return [];
      }
      return platformDistributionsOf(await reply.json(), base, 'installed');
    },
    set: (disabled) => ctx.registry.setDisabledDistributions(PROJECT_ID, disabled),
  }, true);
}

async function serveLocalPaletteRequest(
  request: Request,
  ctx: ILocalRouteContext,
  access: { readonly editor: boolean; readonly pages?: TLocalManagedPalettePages },
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith(EXTERNAL_CODE_PATH)) return serveExternalCode(request, ctx.project, ctx.mirror);
  if (!isLocalPaletteRoute(pathname)) return null;
  if (!access.editor || (request.method !== 'GET' && crossOrigin(request))) {
    return Response.json({ error: { code: 'FORBIDDEN', message: 'A local Workbench session is required' } }, {
      status: 403, headers: { 'cache-control': 'no-store' },
    });
  }
  if (pathname === RECOVERY_PATH) return editorRecovery(request, true);
  if (pathname === DISTRIBUTIONS_PATH) return serveLocalDistributionsRoute(request, ctx);
  if (pathname === PALETTE_EXTENSIONS_PATH) return handlePaletteExtensions(request, ctx.ports.paletteExtensions, true);
  if (pathname === PALETTE_SERVER_VERSIONS_PATH) return handlePaletteServerVersions(request, ctx.ports.paletteServerVersions, true);
  if (pathname === MCP_CATALOG_PATH || pathname === MCP_OVERRIDES_PATH) return serveLocalMcpRoute(request, pathname, ctx);
  return pathname === EXTERNAL_TILE_HOSTS_PATH
    ? handleExternalTileHosts(request, { ...ctx.ports.externalTileHosts, ...access.pages }, { manage: true, owner: true, publish: true })
    : handlePaletteCapabilities(request, ctx.ports.paletteCapabilities, true);
}

/** Local development uses the same revision, attachment, and source policy as a hosted project. */
export async function createLocalPalettePlatform(database: IDatabaseRpc, mirror: ConnectorHandle, disabled: readonly string[] = []): Promise<ILocalPalettePlatform> {
  await database.migrate(REGISTRY_MIGRATIONS);
  await database.query(`INSERT INTO projects (id, subdomain, namespace, status, ready, mode, storage_prefix, created_at, disabled_distributions)
    VALUES (?, ?, ?, 'active', 1, 'shared', '', ?, ?) ON CONFLICT (id) DO NOTHING`,
  [PROJECT_ID, PROJECT_ID, PROJECT_ID, new Date().toISOString(), disabled.length ? JSON.stringify(disabled) : null]);
  const registry = new SqlRegistry(databaseOf(database));
  let pending = Promise.resolve();
  return {
    serialize(run) {
      const work = pending.then(run);
      pending = work.then(() => undefined, () => undefined);
      return work;
    },
    async descriptors(refs) {
      const project = await registry.byId(PROJECT_ID);
      if (!project) throw new HostPlatformUnavailableError('The local palette registry has no project');
      const providers = externalCodeProviders(project, VALIDATION_ORIGIN).filter((provider) => provider.store === 'public-code');
      const fetchImpl = externalCatalogFetch({
        project, publicOrigin: VALIDATION_ORIGIN, store: mirror,
        fetch: () => Promise.resolve(new Response(null, { status: 404 })),
      });
      const descriptors = await Promise.all(providers.map(async (provider) => {
        const found = await loadMergedPublicDescriptors<IModuleDescriptor>([provider], { refs, fetchImpl });
        return enrichDescriptorsWithSettings([provider], found ?? [], { refs, fetchImpl });
      }));
      return descriptors.flat();
    },
    async request(origin, providers, fetchImpl) {
      const project = await registry.byId(PROJECT_ID);
      if (!project) throw new HostPlatformUnavailableError('The local palette registry has no project');
      const composed = [...providers, ...externalCodeProviders(project, origin)];
      const baseCatalogFetch = externalCatalogFetch({ project, publicOrigin: origin, store: mirror, fetch: fetchImpl });
      const catalogFetch = localExtensionFilteredFetch(baseCatalogFetch, project.disabledExtensions);
      const ports = projectPalettePorts({ registry }, project, { providers: composed, codeBase: publicBaseOf(providers), catalogFetch: baseCatalogFetch, mirror, hostCapabilities: { database: true } });
      const routeCtx: ILocalRouteContext = { origin, providers, composed, project, registry, ports, mirror, fetchImpl };
      return {
        providers: composed,
        catalogFetch,
        paletteKey: palettesKeyOf(project),
        disabled: project.disabledDistributions ?? [],
        disabledExtensions: project.disabledExtensions ?? [],
        mcpOverrides: project.mcpOverrides ?? [],
        retiredPaletteVersions: project.retiredPaletteVersions ?? [],
        renderDisabled: renderDisabledOf(project),
        admit: projectCapabilityAdmissionOf(() => Promise.resolve(project)),
        async nativePolicy(palette, version) {
          const release = await ports.paletteCapabilities.offers({ palette, version });
          if (!release || release.source.startsWith('ext/')) return { serverAllowed: false, needsConsent: false };
          const policy = ports.paletteCapabilities.policy(release.source, palette);
          return { serverAllowed: policy?.version === version, needsConsent: paletteReleaseNeedsConsent(release, policy) };
        },
        serve: (request, editor, pages) => serveLocalPaletteRequest(request, routeCtx, { editor, pages }),
      };
    },
  };
}

export { managedPageOffers, parseManagedPageSelection, readManagedPaletteRelease } from '../authorities/content/managedPalettePages';
export type { IManagedPageOffer, IManagedPageSelection } from '../authorities/content/managedPalettePages';
export { makeManagedPaletteChanges } from '../authorities/content/managedPalettePlan';
export type { IManagedPaletteRelease } from '../authorities/content/managedPalettePlan';
export { isManagedRoute, managedRouteConflicts } from '../authorities/content/managedRoutes';
export { SystemPageError } from '../authorities/content/systemPageArtifacts';
export type { IContentEntityRecord, IContentPaletteOrigin } from '@mosetta/tenancy';
export { paletteDatabaseId, fetchPaletteService } from '../host/paletteService';
export { lazyPaletteDatabaseGrant, wrapReadOnlyDatabaseRpc, isReadOnlySql, isStatementBatchReadOnly } from '../capabilities/sqlReadOnlyGuard';
export {
  CAPABILITIES_API_PREFIX,
  READ_ONLY_SITE_CAPABILITIES,
  SITE_RESOURCE_CAPABILITIES,
} from '../capabilities/capabilitiesModel';
export type {
  ICapabilitiesDeclaredSecret,
  ICapabilitiesPaletteEntry,
  ICapabilitiesServedService,
  ICapabilitiesSiteSnapshot,
} from '../capabilities/capabilitiesHttp';
export { approvedMcpListing, isPaletteMcpQuery } from '../host/paletteMcp';
export { COLLECTOR, collectorBinding, disabledAtPath } from './installedServices';
export { readSourceMap } from '../host/sourceMaps';
