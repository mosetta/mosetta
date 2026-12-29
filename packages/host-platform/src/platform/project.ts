// SERVING A PROJECT OF THE PLATFORM'S — the host (host.ts) with the platform's routes plugged in:
// the CLI's sign-in and GitHub (the cabinet's), a person's own repositories, the project's tile
// palettes. No assistant is the host's: a site takes one as a palette (the platform's, as a
// service) — its turns, its tools, dictation and what it draws are that palette's own code. Every
// Worker of the platform's ends here — the dedicated one (one project, config from env), the shared
// one (a project found by host), the cabinet; a standalone host serves host.ts alone.
import type { IOfferingModule } from '@mosetta/server-action/mcp';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { THostCapabilities } from '@mosetta/content/host';
import type { ICapabilitiesPort } from '../capabilities/capabilitiesHttp';
import { isCapabilitiesApiPath, serveProjectCapabilities } from '../capabilities/projectCapabilitiesRoute';
import { handleMembers, MEMBERS_PATH } from '../doors/members';
import type { IMembersHere } from '../doors/members';
import { handleScopes, SCOPES_PATH } from '../doors/scopes';
import type { IScopesHere } from '../doors/scopes';
import { editorsOnly, editorsOrGranted, hostCapabilitiesOf, hostNeedsEditors, serveHost } from '../host/host';
import type { IHostExtension } from '../host/host';
import { readManifestSummary } from '../host/hostDoors';
import type { IHostConfig } from '../host/hostConfigTypes';
import { mayHere, ownsHere } from '../host/people';
import { ProjectPermissionsUnavailable } from '../permissions/projectPermissions';
import { personOf } from '../tokens/tokens';
import type { IFrontDoor, ISiteFront } from './frontDoor';
import { DOMAINS_PATH, handleProjectDomains, MANAGE_DOMAINS_PERMISSION } from './projectDomainsHttp';
import type { IProjectDomainsHere } from './projectDomainsHttp';
import { handleProjectRuntimeContext, RUNTIME_CONTEXT_PATH, runtimeTargets } from './projectRuntimeContextHttp';
import { handleProjectRedirectOrigins, REDIRECT_ORIGINS_PATH } from './projectRedirectOriginsHttp';
import type { IProjectRedirectOriginsHere } from './projectRedirectOriginsHttp';
import { EXTERNAL_TILE_HOSTS_PATH, handleExternalTileHosts } from './externalTileHostsHttp';
import type { IExternalTileHostsHere } from './externalTileHostsHttp';
import { editorRecovery, RECOVERY_PATH } from '../platform/editorRecovery';
import { handlePaletteCapabilities, PALETTE_CAPABILITIES_PATH } from './paletteCapabilitiesHttp';
import type { IPaletteCapabilitiesHere } from './paletteCapabilitiesHttp';
import { handlePaletteExtensions, PALETTE_EXTENSIONS_PATH } from './paletteExtensionsHttp';
import type { IPaletteExtensionsHere } from './paletteExtensionsHttp';
import { handlePaletteServerVersions, PALETTE_SERVER_VERSIONS_PATH } from './paletteServerVersionsHttp';
import type { IPaletteServerVersionsHere } from './paletteServerVersionsHttp';
import {
  handleProjectMcpCatalog,
  handleProjectMcpOverrides,
  MCP_CATALOG_PATH,
  MCP_OVERRIDES_PATH,
} from './projectMcpHttp';
import type { IProjectMcpHere } from './projectMcpHttp';
import {
  handleSiteExport,
  handleSiteImport,
  SITE_EXPORT_PATH,
  SITE_IMPORT_PATH,
} from './sitePortabilityHttp';
import type { ISitePortabilityHere } from './sitePortabilityHttp';
import { DISTRIBUTIONS_PATH, handlePalettesSwitch } from './palettesSwitch';
import type { IPalettesHere } from './palettesSwitch';
import type { IProvisioning } from './provisioning';
import { handleRepositories, REPOSITORIES_PATH } from './resources';
import { approvedForge, handleForgeAsset } from './forgeAssets';
import type { IRepositoryReach } from './resources';
import { handleCatalogDiscovery, WELL_KNOWN_CATALOG_PATH } from './catalogDiscovery';
import type { ICatalogDiscoveryDocument } from './catalogDiscovery';
import { resolveTrustedPaletteSource } from '../palettes/systemPaletteOwners';

export { edgeCache, PROJECT_PATH, VISITOR_BODY_MAX, withDisabledDistributions, withDraftAccess, withPublicOrigin, withRetiredVersions } from '../host/host';

export const FORGE_PREFIX = '/__mosetta__/forge';

function forgeTargetUrl(options: { readonly pathname: string; readonly method: string; readonly apiOrigin: string; readonly palette: string }): string | null {
  const { pathname, method, apiOrigin, palette } = options;
  const rel = pathname.slice(FORGE_PREFIX.length);
  if (rel === '/sources' && method === 'GET') return `${apiOrigin}/v1/palettes/${palette}/sources`;
  if (rel === '/released' && method === 'GET') return `${apiOrigin}/v1/palettes/${palette}/released`;
  if (rel === '/lock' && method === 'POST') return `${apiOrigin}/v1/palettes/${palette}/lock`;
  if (rel === '/draft' && method === 'POST') return `${apiOrigin}/v1/code/palettes/${palette}/draft`;
  if (rel.startsWith('/npm/') && method === 'GET') return `${apiOrigin}/v1/forge${rel}`;
  if (rel.startsWith('/framework/') && method === 'GET') return `${apiOrigin}/v1/forge${rel}`;
  return null;
}

async function handleForgeProxy(request: Request, config: IProjectConfig, allowed: boolean): Promise<Response> {
  if (!allowed || !approvedForge(config)) return Response.json({ error: { code: 'FORBIDDEN', message: 'Connected Forge and code.edit permission required' } }, { status: 403 });
  const url = new URL(request.url);
  if (!config.siteCode || !config.projectId || !config.identity?.delegate) {
    return Response.json({ error: { code: 'NO_FORGE', message: 'this site has no browser forge configured' } }, { status: 501 });
  }
  const upstreamUrl = forgeTargetUrl({ pathname: url.pathname, method: request.method, apiOrigin: config.siteCode.api.replace(/\/+$/, ''), palette: config.siteCode.palette });
  if (!upstreamUrl) {
    return Response.json({ error: { code: 'NOT_FOUND', message: 'no such forge endpoint' } }, { status: 404 });
  }
  const delegated = await config.identity.delegate({
    via: 'workbench:forge',
    projects: [{ projectId: config.projectId }],
  });
  const headers = new Headers();
  headers.set('authorization', `Bearer ${delegated.accessToken}`);
  const contentType = request.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);
  const fetchImpl = config.siteFetch ?? ((input, init) => fetch(input, init));
  const body = request.method === 'POST' ? await request.arrayBuffer() : undefined;
  return fetchImpl(new Request(upstreamUrl, { method: request.method, headers, ...(body !== undefined ? { body } : {}) }));
}

/** Optional provider-specific route extension mounted on a provisioning-enabled host (e.g. GitHub App callback redirector). */
export interface IPlatformRouteExtension {
  readonly prefix: string;
  readonly handle: (request: Request) => Response | Promise<Response>;
}

/** the platform's config over the host's: a project of the platform's, with its registry and its services */
export interface IProjectConfig extends IHostConfig {
  /** the cabinet — the person's projects; null — the platform's own domain, if any */
  readonly cabinetOrigin?: string | null;
  /** the platform's own domain shown as its landing, the cabinet's old addresses sent on — the cabinet's Worker only */
  readonly frontDoor?: IFrontDoor | null;
  /** the cabinet's pages as a site of the platform's, this Worker in front of it — the cabinet's Worker only */
  readonly siteFront?: ISiteFront | null;
  /** the person's own repositories, to link one to this project; absent — no GitHub app here */
  readonly repositories?: IRepositoryReach | null;
  /** optional GitHub App route extension mounted on provisioning hosts; absent — no GitHub routes served */
  readonly githubRoutes?: IPlatformRouteExtension | null;
  /** the platform's tile palettes the project switches on and off; absent — none here */
  readonly palettes?: IPalettesHere | null;
  /** external public HTTPS tile hosts attached to this project; absent — none here */
  readonly externalTileHosts?: IExternalTileHostsHere | null;
  readonly paletteCapabilities?: IPaletteCapabilitiesHere | null;
  readonly paletteExtensions?: IPaletteExtensionsHere | null;
  readonly paletteServerVersions?: IPaletteServerVersionsHere | null;
  /** built-in site MCP catalog and override settings; absent — returns 501 */
  readonly projectMcp?: IProjectMcpHere | null;
  /** portable single-site .tar.gz export/import port; absent — returns 501 */
  readonly sitePortability?: ISitePortabilityHere | null;
  /** custom domains attached to this project; absent — returns 501 */
  readonly domains?: IProjectDomainsHere | null;
  /** project-level allowlist of external HTTPS redirect origins; absent — returns 501 */
  readonly redirectOrigins?: IProjectRedirectOriginsHere | null;
  /** the project's people and roles, managed from its site; absent — no list of them here */
  readonly members?: IMembersHere | null;
  readonly scopes?: IScopesHere | null;
  /** the person's projects and creating new ones — the platform's cabinet only; null elsewhere */
  readonly provisioning: IProvisioning | null;
  /** Public catalogue transport for the same-origin browser worker. */
  readonly forgeAssetFetch?: typeof fetch;
  /** Public project catalog discovery document served at `/.well-known/mosetta-catalog.json`. */
  readonly catalogDiscovery?: ICatalogDiscoveryDocument | null;
  /** Unified Capabilities HTTP API port served at `/__mosetta__/capabilities/*`. */
  readonly capabilitiesApi?: ICapabilitiesPort | null;
}

/** what the platform keeps for the editor beyond the host's own — only what this project has */
function platformCapabilitiesOf(config: IProjectConfig): THostCapabilities {
  const declared: Partial<Record<keyof THostCapabilities, string>> = {};
  if (config.repositories) declared.repositories = REPOSITORIES_PATH;
  if (config.palettes) declared.palettes = DISTRIBUTIONS_PATH;
  if (config.members) declared.members = MEMBERS_PATH;
  if (config.identity?.invitationCommand) declared.invitations = '/__mosetta__/invitations';
  if (config.scopes) declared.scopes = SCOPES_PATH;
  return declared;
}

type TPlatformRouteHandler = (
  request: Request,
  config: IProjectConfig,
  again: (inner: Request) => Promise<Response>,
) => Promise<Response>;

async function loadProjectOffers(request: Request, again: (inner: Request) => Promise<Response>): Promise<readonly IOfferingModule[]> {
  const res = await again(new Request(new URL('/api/server-action/', request.url), {
    method: 'GET',
    headers: { accept: 'application/json' },
  }));
  if (!res.ok) return [];
  const data = await res.json().catch(() => null) as { modules?: IOfferingModule[] } | null;
  return Array.isArray(data?.modules) ? data.modules : [];
}

const EXACT_PLATFORM_ROUTES: Readonly<Record<string, TPlatformRouteHandler>> = {
  [REPOSITORIES_PATH]: (request, config) => editorsOrGranted(request, config, 'repositories.read', (session) => handleRepositories(request, personOf(session), config.repositories)),
  [RECOVERY_PATH]: (request, config) => editorsOnly(request, config, (session) => Promise.resolve(editorRecovery(
    request,
    ownsHere(config, session.sub),
    resolveTrustedPaletteSource(config.providers, '@mosetta/editor', { trustedSources: config.trustedServiceSources }),
  ))),
  [DISTRIBUTIONS_PATH]: (request, config) => editorsOnly(request, config, (session) => handlePalettesSwitch(request, config.palettes, mayHere(config, session.sub, 'palettes.manage'))),
  [EXTERNAL_TILE_HOSTS_PATH]: (request, config) => editorsOnly(request, config, (session) => handleExternalTileHosts(request, config.externalTileHosts, { manage: mayHere(config, session.sub, 'palettes.manage') || mayHere(config, session.sub, 'content.edit', 'common'), owner: ownsHere(config, session.sub), publish: mayHere(config, session.sub, 'content.publish', 'common') })),
  [PALETTE_CAPABILITIES_PATH]: (request, config) => editorsOnly(request, config, (session) => handlePaletteCapabilities(request, config.paletteCapabilities, ownsHere(config, session.sub))),
  [PALETTE_EXTENSIONS_PATH]: (request, config) => editorsOnly(request, config, (session) => handlePaletteExtensions(request, config.paletteExtensions, ownsHere(config, session.sub))),
  [PALETTE_SERVER_VERSIONS_PATH]: (request, config) => editorsOnly(request, config, (session) => handlePaletteServerVersions(request, config.paletteServerVersions, ownsHere(config, session.sub) || mayHere(config, session.sub, 'palettes.manage'))),
  [MCP_CATALOG_PATH]: (request, config, again) => editorsOnly(request, config, (session) => handleProjectMcpCatalog(request, config.projectMcp, {
    canManage: ownsHere(config, session.sub) || mayHere(config, session.sub, 'palettes.manage'),
    listOffers: () => loadProjectOffers(request, again),
  })),
  [MCP_OVERRIDES_PATH]: (request, config) => editorsOnly(request, config, (session) => handleProjectMcpOverrides(
    request,
    config.projectMcp,
    ownsHere(config, session.sub) || mayHere(config, session.sub, 'palettes.manage'),
  )),
  [SITE_EXPORT_PATH]: (request, config) => editorsOnly(request, config, (session) => handleSiteExport(request, config.sitePortability, ownsHere(config, session.sub))),
  [SITE_IMPORT_PATH]: (request, config) => editorsOnly(request, config, (session) => handleSiteImport(request, config.sitePortability, ownsHere(config, session.sub))),
  [DOMAINS_PATH]: (request, config) => editorsOnly(request, config, (session) => handleProjectDomains(request, config.domains, {
    owner: ownsHere(config, session.sub),
    canManage: mayHere(config, session.sub, MANAGE_DOMAINS_PERMISSION),
  })),
  [RUNTIME_CONTEXT_PATH]: (request, config, again) => editorsOnly(request, config, (session) => handleProjectRuntimeContext(
    request, config.loader?.supportsContextPolicy ? config.runtimeContext : undefined,
    {
      ownerId: ownsHere(config, session.sub) ? session.sub : null,
      catalog: async () => {
        const [site, offers] = await Promise.all([readManifestSummary(config), loadProjectOffers(request, again)]);
        return runtimeTargets(site.runtimePages ?? [], offers);
      },
    },
  )),
  [REDIRECT_ORIGINS_PATH]: (request, config) => editorsOnly(request, config, (session) => handleProjectRedirectOrigins(
    request,
    config.redirectOrigins,
    ownsHere(config, session.sub),
  )),
  [MEMBERS_PATH]: (request, config) => editorsOnly(request, config, (session) => handleMembers(request, config.members, { userId: session.sub, ceiling: config.people.get(session.sub) ?? [] })),
  [SCOPES_PATH]: (request, config) => editorsOnly(request, config, (session) => handleScopes(request, config.scopes, { userId: session.sub, ceiling: config.people.get(session.sub) ?? [] })),
};

/** the platform's routes, plugged into the host */
export const platformRoutes: IHostExtension<IProjectConfig> = {
  capabilities: platformCapabilitiesOf,
  // the platform's own site — its projects list, where the workbench's way back leads
  describe: (config, owner) => ({
    ...(owner && config.loader?.supportsContextPolicy && config.runtimeContext?.setHandler
      ? { runtimeContextPath: RUNTIME_CONTEXT_PATH } : {}),
    platformOrigin: config.cabinetOrigin ?? (config.platformDomain ? `https://${config.platformDomain}` : null),
    ...(config.siteCode && approvedForge(config) ? { forge: FORGE_PREFIX } : {}),
    ...(config.domains?.siteOrigin ? { domainsOrigin: config.domains.siteOrigin } : {}),
  }),
  needsEditors: (pathname) => pathname in EXACT_PLATFORM_ROUTES
    || isCapabilitiesApiPath(pathname)
    || pathname === '/__mosetta__/invitations'
    || (pathname.startsWith(`${FORGE_PREFIX}/`) && !pathname.startsWith(`${FORGE_PREFIX}/assets/`)),
  async serve(...args: Parameters<IHostExtension<IProjectConfig>['serve']>) {
    const [request, config, , again] = args;
    const { pathname } = new URL(request.url);
    if (pathname === WELL_KNOWN_CATALOG_PATH) {
      return handleCatalogDiscovery(request, config.catalogDiscovery);
    }
    if (isCapabilitiesApiPath(pathname)) {
      return editorsOnly(request, config, (session) => serveProjectCapabilities({ request, config, session, again }));
    }
    if (pathname === '/__mosetta__/invitations') {
      return config.identity?.invitationCommand ? config.identity.invitationCommand(request)
        : new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
    }
    if (pathname.startsWith(`${FORGE_PREFIX}/assets/`)) {
      return handleForgeAsset(request, config, pathname.slice(`${FORGE_PREFIX}/assets/`.length));
    }
    if (pathname.startsWith(`${FORGE_PREFIX}/`)) {
      return editorsOnly(request, config, (session) => handleForgeProxy(request, config, mayHere(config, session.sub, 'code.edit')));
    }
    const exact = EXACT_PLATFORM_ROUTES[pathname];
    if (exact) return exact(request, config, again);
    // connecting a person's GitHub — optional extension on provisioning hosts
    const github = config.githubRoutes;
    if (github && config.provisioning && (pathname === github.prefix || pathname.startsWith(`${github.prefix}/`))) {
      return github.handle(request);
    }
    return null;
  },
};

/**
 * What this project's host keeps for the editor beyond the protocol's routes, by name → the path
 * where it answers: the host's own and the platform's — only what it can serve here.
 */
export function declaredCapabilities(config: IProjectConfig): THostCapabilities {
  return { ...hostCapabilitiesOf(config), ...platformCapabilitiesOf(config) };
}

/** the paths whose answer depends on who may edit — a Worker that loads editors lazily asks this */
export function needsEditors(request: Request, isEditingSurface: (url: URL) => boolean): boolean {
  const url = new URL(request.url);
  return hostNeedsEditors(url.pathname) || platformRoutes.needsEditors(url.pathname) || isEditingSurface(url);
}

export async function serveProject(
  ...args: [request: Request, config: IProjectConfig, runner: FactoryGate, ctx: IHostContext | undefined]
): Promise<Response> {
  const [request, config, runner, ctx] = args;
  try {
    return await serveHost(request, config, runner, ctx, platformRoutes);
  } catch (error) {
    if (error instanceof ProjectPermissionsUnavailable) return error.response();
    throw error;
  }
}
