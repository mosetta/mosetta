import { createCapabilitiesPort } from '../capabilities/capabilitiesHttp';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { GithubClient } from '@mosetta/github';
import { publicBaseOf } from '@mosetta/stores';
import { ProjectScopeRegistry } from '@mosetta/tenancy';
import type { IProjectRecord } from '@mosetta/tenancy';
import type { IMembersHere } from '../doors/members';
import type { IHostConfig } from '../host/hostConfigTypes';
import type { TPeople } from '../host/people';
import { renderDisabledOf } from '../palettes/installedServices';
import { runtimeContextFor } from '../platform/projectRuntimeContextHttp';
import { projectPermissions } from '../permissions/projectPermissions';
import { catalogDiscoveryForProject } from '../platform/catalogDiscovery';
import type { IPalettesHere } from '../platform/palettesSwitch';
import type { IProjectConfig } from '../platform/project';
import type { IProjectMcpHere } from '../platform/projectMcpHttp';
import { hostOf, providersFor } from '../platform/provisioning';
import type { IPlatformDistribution } from '../platform/provisioning';
import type { IRepositoryReach } from '../platform/resources';
import { apiOriginOf, subdomainOf } from './hostWiring';
import { platformDistributions } from './projectWiring';
import type { IPortablePlatformConfig } from './platformWiringConfig';
import { projectPalettePorts } from './platformWiringPalettes';

/** A person's own GitHub repositories read through the platform's GitHub app installations. */
export function repositoryReachOf(
  platform: Pick<IPortablePlatformConfig, 'githubApp' | 'githubInstallations' | 'cabinetOrigin'>,
): IRepositoryReach | null {
  const { githubApp: app, githubInstallations: installations, cabinetOrigin: cabinet } = platform;
  if (!app || !installations || !cabinet) return null;
  const at = (step: string, back: string): string => `${cabinet}/__mosetta__/github/${step}?return=${encodeURIComponent(back)}`;
  return {
    mine: async (person) => {
      const own = (await installations.list(person)).slice(0, 10);
      const client = new GithubClient();
      return (await Promise.all(own.map((i) => client.listInstallationRepositories(app, i.installationId)))).flat();
    },
    connect: (back) => at('connect', back),
    add: (back) => at('add', back),
  };
}

function membersOf(
  platform: Pick<IPortablePlatformConfig, 'registry' | 'storeTemplate' | 'permissionCatalogues'>,
  project: IProjectRecord,
): IMembersHere {
  const { registry } = platform;
  return {
    state: () => registry.roleState(project.id),
    members: () => registry.members(project.id),
    scopes: () => registry.scopes(project.id),
    permissions: () => (platform.permissionCatalogues ?? projectPermissions).read(providersFor(platform.storeTemplate, project), project.disabledDistributions),
    change: (...args: Parameters<IMembersHere['change']>) => {
      const [revision, actor, change, operations] = args;
      return registry.changeRoles(project.id, revision, actor, change, operations);
    },
  };
}

const knownPalettes = new Map<string, () => Promise<readonly IPlatformDistribution[]>>();

function palettesOf(
  platform: Pick<IPortablePlatformConfig, 'registry' | 'invalidatePublicProject'>,
  project: IProjectRecord,
  codeBase: string,
): IPalettesHere {
  const base = codeBase.endsWith('/') ? codeBase : `${codeBase}/`;
  let known = knownPalettes.get(base);
  if (!known) {
    known = platformDistributions(base, 'installed');
    knownPalettes.set(base, known);
  }
  return {
    known,
    disabled: project.disabledDistributions ?? [],
    set: async (disabled) => {
      const saved = await platform.registry.setDisabledDistributions(project.id, disabled);
      if (saved) platform.invalidatePublicProject?.(project.subdomain);
      return saved;
    },
  };
}

function domainsOf(
  platform: IPortablePlatformConfig,
  project: IProjectRecord,
  scheme: 'http' | 'https',
): NonNullable<IProjectConfig['domains']> {
  return {
    list: () => platform.registry.domains.list(project.id),
    byId: (id) => platform.registry.domains.byId(project.id, id),
    add: (rawDomain) => platform.registry.domains.add(project.id, rawDomain),
    markVerified: (id) => platform.registry.domains.markVerified(project.id, id),
    remove: (id) => platform.registry.domains.remove(project.id, id),
    siteOrigin: `${scheme}://${hostOf(project, platform)}`,
    cnameTarget: platform.platformDomain ? `sites.${platform.platformDomain}` : platform.projectsDomain,
    disallowedSuffixes: [platform.projectsDomain, ...(platform.platformDomain ? [platform.platformDomain] : [])],
    invalidate: (domain) => platform.invalidatePublicProject?.(domain),
  };
}

function redirectOriginsOf(
  platform: IPortablePlatformConfig,
  project: IProjectRecord,
  canonicalOrigin: string,
): NonNullable<IProjectConfig['redirectOrigins']> {
  return {
    list: () => project.allowedRedirectOrigins ?? [],
    set: (origins) => platform.registry.setAllowedRedirectOrigins(project.id, origins),
    canonicalOrigin, authOrigin: platform.authOrigin,
    invalidate: () => platform.invalidatePublicProject?.(project.subdomain),
  };
}

function projectHostCapabilities(platform: Pick<IPortablePlatformConfig, 'secrets' | 'telemetry'>, project: Pick<IProjectRecord, 'id'>, databaseGrant?: IHostConfig['databaseGrant']) {
  return { database: Boolean(project.id && databaseGrant), secrets: Boolean(project.id && platform.secrets), telemetry: Boolean(platform.telemetry) };
}

function projectMcpOf(
  platform: Pick<IPortablePlatformConfig, 'registry' | 'invalidatePublicProject'>,
  project: IProjectRecord,
  options: { readonly providers: readonly IProjectConfig['providers'][number][]; readonly publicOrigin: string },
): IProjectMcpHere {
  const origin = options.publicOrigin.replace(/\/+$/, '');
  return {
    endpointUrl: `${origin}/mcp`,
    providers: options.providers,
    disabledDistributions: project.disabledDistributions ?? [],
    disabledExtensions: project.disabledExtensions ?? [],
    mcpOverrides: project.mcpOverrides ?? [],
    paletteCapabilities: project.paletteCapabilities ?? [],
    externalTileHosts: project.externalTileHosts ?? [],
    setOverride: async (input) => {
      const saved = await platform.registry.mcpOverrides.set(project.id, input);
      if (saved) platform.invalidatePublicProject?.(project.subdomain);
      return saved;
    },
  };
}

function scopesOf(
  platform: Pick<IPortablePlatformConfig, 'registry' | 'storeTemplate' | 'permissionCatalogues'>,
  project: IProjectRecord,
): NonNullable<IProjectConfig['scopes']> {
  return {
    state: () => platform.registry.roleState(project.id),
    scopes: () => platform.registry.scopes(project.id),
    permissions: () => (platform.permissionCatalogues ?? projectPermissions).read(providersFor(platform.storeTemplate, project), project.disabledDistributions),
    change: (...changeArgs: Parameters<NonNullable<IProjectConfig['scopes']>['change']>) => {
      const [revision, actor, change, operations] = changeArgs;
      return new ProjectScopeRegistry(platform.registry, operations).change(project.id, revision, actor, change);
    },
  };
}

function capabilitiesPortOf(input: {
  readonly platform: IPortablePlatformConfig;
  readonly project: IProjectRecord;
  readonly providers: readonly import('@mosetta/stores').IStoreConnector[];
  readonly host: string;
  readonly scheme: 'http' | 'https';
  readonly api: string | null;
  readonly ports: {
    readonly databaseGrant?: IHostConfig['databaseGrant'];
    readonly ctx?: IHostContext;
    readonly catalogFetch?: typeof fetch;
    readonly catalogOrigin?: string;
  };
}) {
  const { platform, project, providers, host, scheme, api, ports } = input;
  const fallbackOrigin = `${scheme}://${host}`;
  const platformOrigin = platform.cabinetOrigin ?? (platform.platformDomain ? `${scheme}://${platform.platformDomain}` : null);
  return createCapabilitiesPort({
    project,
    providers,
    origin: ports.catalogOrigin ?? fallbackOrigin,
    publicOrigin: project.publicOrigin ?? fallbackOrigin,
    platformOrigin,
    apiOrigin: api,
    defaultServices: platform.defaultServices ?? [],
    listSecretNames: platform.secrets
      ? async () => (await platform.secrets!.list(project.id)).map((entry) => ({ scope: entry.scope || project.namespace, name: entry.name }))
      : undefined,
    openDatabase: ports.databaseGrant
      ? (dbId) => (ports.databaseGrant!(dbId, ports.ctx)?.() as IDatabaseRpc | null | undefined) ?? null
      : undefined,
    fetchImpl: ports.catalogFetch,
  });
}

function remoteActionOriginOf(project: IProjectRecord): NonNullable<IHostConfig['remoteActionOrigin']> {
  return (target) => {
    const provider = target.source.provider;
    if (provider?.startsWith('ext/')) {
      const id = provider.slice('ext/'.length);
      const external = project.externalTileHosts?.find((host) => host.id === id);
      if (external?.url) return external.url;
    }
    return target.sourceUrl ?? null;
  };
}

/** Derives a project's runtime config from the shared platform config and project record. */
export function projectConfigFor(
  ...args: [
    platform: IPortablePlatformConfig,
    project: IProjectRecord,
    host: string,
    people: TPeople,
    ports?: {
      readonly databaseGrant?: IHostConfig['databaseGrant'];
      readonly ctx?: IHostContext;
      readonly clientIp?: IHostConfig['clientIp'];
      readonly scheme?: 'http' | 'https';
      readonly catalogFetch?: typeof fetch;
      readonly catalogOrigin?: string;
    },
  ]
): IProjectConfig {
  const [platform, project, host, people, ports = {}] = args;
  const scheme = ports.scheme ?? 'https';
  const canonicalOrigin = `${scheme}://${hostOf(project, platform)}`;
  const publicOrigin = project.publicOrigin ?? `${scheme}://${host}`;
  const providers = providersFor(platform.storeTemplate, project, ports.catalogOrigin ?? `${scheme}://${host}`);
  const codeBase = publicBaseOf(providers);
  const api = apiOriginOf(platform, scheme);
  return {
    providers,
    providerOrigin: codeBase,
    forgeAssetFetch: ports.catalogFetch,
    manifestFetch: ports.catalogFetch,
    publicOrigin,
    canonicalOrigin,
    runtimeContext: runtimeContextFor(platform, project.id),
    allowedRedirectOrigins: project.allowedRedirectOrigins ?? [],
    sessionSecret: platform.sessionSecret,
    authOrigin: platform.authOrigin,
    accountUrl: platform.accountUrl ?? null,
    people,
    editPages: platform.editPages,
    loader: platform.loader,
    translator: platform.translator,
    publicActions: platform.publicActions,
    projectId: project.id,
    platformDomain: platform.platformDomain,
    cabinetOrigin: platform.cabinetOrigin,
    provisioning: null,
    repositories: repositoryReachOf(platform),
    secrets: platform.secrets,
    paletteService: platform.paletteService,
    telemetry: platform.telemetry ?? null,
    palettes: codeBase ? palettesOf(platform, project, codeBase) : null,
    ...projectPalettePorts(platform, project, {
      providers,
      codeBase,
      catalogFetch: ports.catalogFetch,
      storeTemplate: platform.storeTemplate,
      trustedServiceSources: platform.trustedServiceSources,
      hostCapabilities: projectHostCapabilities(platform, project, ports.databaseGrant),
    }),
    sitePortability: platform.sitePortabilityFor?.(project) ?? null,
    domains: domainsOf(platform, project, scheme),
    redirectOrigins: redirectOriginsOf(platform, project, canonicalOrigin),
    members: membersOf(platform, project),
    scopes: scopesOf(platform, project),
    siteCode: api ? { api, palette: project.namespace } : null,
    defaultServices: platform.defaultServices ?? [],
    composition: {
      attach: (connection) => platform.registry.attachServed(project.id, connection.brand, connection.publisher),
      detach: (brand) => platform.registry.detachServed(project.id, brand),
    },
    disabledDistributions: project.disabledDistributions ?? [],
    disabledExtensions: project.disabledExtensions,
    mcpOverrides: project.mcpOverrides,
    projectMcp: projectMcpOf(platform, project, { providers, publicOrigin }),
    retiredPaletteVersions: project.retiredPaletteVersions ?? [],
    renderDisabled: renderDisabledOf(project, platform.trustedServiceSources),
    trustedServiceSources: platform.trustedServiceSources,
    catalogDiscovery: catalogDiscoveryForProject(project, providers, publicOrigin),
    capabilitiesApi: capabilitiesPortOf({ platform, project, providers, host, scheme, api, ports }),
    remoteActionOrigin: remoteActionOriginOf(project),
    databaseGrant: ports.databaseGrant,
    clientIp: ports.clientIp,
  };
}

/** Redirect descriptor for a project moved from `<site>.<platformDomain>` to `<site>.<projectsDomain>`. */
export function movedAddress(
  ...args: [url: URL, projectsDomain: string, platformDomain: string | null, scheme?: 'http' | 'https']
): { subdomain: string; location: string } | null {
  const [url, projectsDomain, platformDomain, scheme = 'https'] = args;
  if (!platformDomain) return null;
  const subdomain = subdomainOf(url.hostname, platformDomain);
  return subdomain ? { subdomain, location: `${scheme}://${subdomain}.${projectsDomain}${url.pathname}${url.search}` } : null;
}
