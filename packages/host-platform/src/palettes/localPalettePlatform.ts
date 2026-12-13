import type { IModuleDescriptor } from '@mosetta/content';
import { databaseOf } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { publicBaseOf } from '@mosetta/stores';
import type { ConnectorHandle, IStoreConnector } from '@mosetta/stores';
import { REGISTRY_MIGRATIONS, SqlRegistry } from '@mosetta/tenancy';
import type { IExternalTileHostRecord } from '@mosetta/tenancy';
import { HostPlatformUnavailableError } from '../errors';
import { crossOrigin } from '../host/gateKeeper';
import { projectCapabilityAdmissionOf } from '../host/projectCapabilityAdmission';
import type { TProjectCapabilityAdmission } from '../host/projectCapabilityAdmission';
import { EXTERNAL_TILE_HOSTS_PATH, handleExternalTileHosts } from '../platform/externalTileHostsHttp';
import type { IExternalTileHostsHere } from '../platform/externalTileHostsHttp';
import { handlePaletteCapabilities, PALETTE_CAPABILITIES_PATH, paletteReleaseNeedsConsent } from '../platform/paletteCapabilitiesHttp';
import { DISTRIBUTIONS_PATH, handlePalettesSwitch } from '../platform/palettesSwitch';
import { palettesKeyOf, platformDistributionsOf } from '../platform/provisioningStores';
import { projectPalettePorts } from '../wiring/platformWiringPalettes';
import { EXTERNAL_CODE_PATH, externalCatalogFetch, externalCodeProviders, serveExternalCode } from './externalCodeStore';
import { enrichDescriptorsWithSettings, loadMergedPublicDescriptors } from './storeCatalogReader';

export { DISTRIBUTIONS_PATH } from '../platform/palettesSwitch';
export { EXTERNAL_CODE_PATH } from './externalCodeStore';
export { limitActionGrants } from '../host/projectCapabilityAdmission';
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
  return pathname === DISTRIBUTIONS_PATH || pathname === EXTERNAL_TILE_HOSTS_PATH || pathname === PALETTE_CAPABILITIES_PATH || pathname.startsWith(EXTERNAL_CODE_PATH);
}

export function localPaletteAssetBase(host: IExternalTileHostRecord, origin: string): string | undefined {
  if (!host.pin) return undefined;
  const connector = externalCodeProviders({ externalTileHosts: [host] }, origin)[0]?.connector;
  return connector?.transport === 'web' ? connector.url : undefined;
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
      const catalogFetch = externalCatalogFetch({ project, publicOrigin: origin, store: mirror, fetch: fetchImpl });
      const ports = projectPalettePorts({ registry }, project, { providers: composed, codeBase: publicBaseOf(providers), catalogFetch, mirror });
      return {
        providers: composed,
        catalogFetch,
        paletteKey: palettesKeyOf(project),
        disabled: project.disabledDistributions ?? [],
        admit: projectCapabilityAdmissionOf(() => Promise.resolve(project)),
        async nativePolicy(palette, version) {
          const release = await ports.paletteCapabilities.offers({ palette, version });
          if (!release || release.source.startsWith('ext/')) return { serverAllowed: false, needsConsent: false };
          const policy = ports.paletteCapabilities.policy(release.source, palette);
          return { serverAllowed: policy?.version === version, needsConsent: paletteReleaseNeedsConsent(release, policy) };
        },
        async serve(request, editor, pages) {
          const { pathname } = new URL(request.url);
          if (pathname.startsWith(EXTERNAL_CODE_PATH)) return serveExternalCode(request, project, mirror);
          if (!isLocalPaletteRoute(pathname)) return null;
          if (!editor || (request.method !== 'GET' && crossOrigin(request))) {
            return Response.json({ error: { code: 'FORBIDDEN', message: 'A local Workbench session is required' } }, {
              status: 403, headers: { 'cache-control': 'no-store' },
            });
          }
          if (pathname === DISTRIBUTIONS_PATH) return handlePalettesSwitch(request, {
            disabled: project.disabledDistributions ?? [],
            known: async () => {
              const base = publicBaseOf(providers);
              const reply = await fetchImpl(new URL('index.json', base));
              if (!reply.ok) {
                await reply.body?.cancel();
                return [];
              }
              return platformDistributionsOf(await reply.json(), base);
            },
            set: (disabled) => registry.setDisabledDistributions(PROJECT_ID, disabled),
          }, true);
          return pathname === EXTERNAL_TILE_HOSTS_PATH
            ? handleExternalTileHosts(request, { ...ports.externalTileHosts, ...pages }, { manage: true, owner: true, publish: true })
            : handlePaletteCapabilities(request, ports.paletteCapabilities, true);
        },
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
