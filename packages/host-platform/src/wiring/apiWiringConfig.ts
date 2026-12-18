import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { ConnectorHandle } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlRegistry, SqlRootSourcePolicies } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRegistry, ISqlDatabase } from '@mosetta/tenancy';
import {
  BrowserBindingPhotographer,
  CloudflareBrowserRestAdapter,
  HttpBrowserPhotographer,
} from '@mosetta/web-scout';
import type { IBrowserBinding, IPagePhotographer } from '@mosetta/web-scout';
import type { IApiCodeIoConfig } from '../authorities/apiCodeIo';
import { OriginSourcePolicies, RootSourcePolicies } from '../authorities/sourcePolicy';
import type { IRootSourceDeployment } from '../authorities/sourcePolicy';
import { ProjectConfigError } from '../host/hostConfigTypes';
import type { IHttpFetcher } from '../internal/internalAuth';
import { projectPermissions, ProjectPermissionCatalogues } from '../permissions/projectPermissions';
import { paletteTarget, parsePaletteTemplate, parsePublishTargets } from '../platform/apiHost';
import type { IPublishTarget } from '../platform/apiHost';
import type { IBuildCoordinator } from '../platform/buildCoordinator';
import type { IProjectConfig } from '../platform/project';
import type { IPortableProjectEnv } from './projectWiring';

export const DEFAULT_API_NPM_REGISTRY = 'https://registry.npmjs.org';

/** Service binding / plain HTTP fetcher for inter-service calls. */
export interface IServiceBinding extends IHttpFetcher {}

/** Portable API environment fields (zero Cloudflare/DO bindings). */
export interface IPortableApiEnv extends IPortableProjectEnv {
  readonly PUBLISH_TARGETS?: string;
  readonly ROOT_SOURCE_DEPLOYMENT?: IRootSourceDeployment;
  readonly ROOT_SOURCE_MODE?: string;
  readonly API_NAMESPACE?: string;
  readonly PLATFORM_CODE?: string;
  readonly PLATFORM?: IServiceBinding;
  /** Optional internal base URL for PLATFORM calls (default: `https://platform.internal`). */
  readonly PLATFORM_ORIGIN?: string;
  readonly BROWSER?: IBrowserBinding;
  readonly SCREENSHOT_SERVICE_URL?: string;
  readonly SCREENSHOT_SERVICE_TOKEN?: string;
  readonly CLOUDFLARE_API_TOKEN?: string;
  readonly CLOUDFLARE_ACCOUNT_ID?: string;
  readonly PALETTE_FRAMEWORK_VERSION?: string;
  readonly BUILDER_VERSION?: string;
  readonly NPM_REGISTRY?: string;
  readonly OPERATOR_PERMISSION?: string;
  /** Shared secret protecting internal GET /v1/internal/source-map calls. */
  readonly SOURCE_MAP_TOKEN?: string;
}

/** Portable sites reach config used by API & MCP tools. */
export interface IPortableSitesConfig {
  readonly projectsDomain: string;
  readonly paletteFrameworkVersion?: string;
  readonly platformCode: string;
  readonly registry: IProjectRegistry;
  readonly platform: IServiceBinding | null;
  readonly browser: IPagePhotographer | IBrowserBinding | null;
}

/** Portable builder port used by API builds (Cloudflare Builder DO or HttpBuildCoordinator). */
export interface IPortableApiBuilder {
  readonly version: string;
  coordinator(projectId: string, version: string): IBuildCoordinator;
}

export interface IPortableApiConfig {
  readonly project: IProjectConfig;
  readonly storeFetch?: typeof fetch;
  readonly targets: ReadonlyMap<string, IPublishTarget>;
  readonly projectRegistry: IProjectRegistry | null;
  readonly cabinetProjectId: string | null;
  readonly operatorPermission: string | null;
  readonly identityIssuer: string | null;
  readonly palettes: {
    readonly template: readonly unknown[];
    readonly registry: IProjectRegistry;
    readonly permissions: (project: IProjectRecord) => Promise<readonly IOperationDefinition[]>;
  } | null;
  readonly namespace: string;
  readonly sites: IPortableSitesConfig | null;
  readonly builder: IPortableApiBuilder | null;
  readonly registry: string;
}

export interface IApiMigrationTarget {
  readonly projectsDomain?: string;
  readonly cabinetProjectId: string;
  readonly operatorPermission: string;
  readonly open: () => IDatabaseRpc;
}

export interface IApiPorts {
  readonly project: IProjectConfig;
  readonly registryDb: ISqlDatabase | null;
  readonly storeFetch?: typeof fetch;
  readonly builder?: IPortableApiBuilder | null;
  readonly defaultNpmRegistry?: string;
  readonly allowHttpLocalIssuer?: boolean;
}

export const apiInternalSecretOf = (env: Pick<IPortableApiEnv, 'IDENTITY_INTERNAL_SECRET'>): string | undefined => env.IDENTITY_INTERNAL_SECRET;

/** Resolves a provider-neutral screenshot photographer for API MCP tools from portable env settings. */
export function apiPhotographerOf(env: IPortableApiEnv, fetchImpl?: typeof fetch): IPagePhotographer | null {
  const endpoint = env.SCREENSHOT_SERVICE_URL?.trim();
  if (endpoint) {
    const token = env.SCREENSHOT_SERVICE_TOKEN?.trim() || undefined;
    return new HttpBrowserPhotographer({
      endpoint,
      ...(token ? { token } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }
  const cfToken = env.CLOUDFLARE_API_TOKEN?.trim();
  const cfAccountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (cfToken && cfAccountId) {
    return new BrowserBindingPhotographer(new CloudflareBrowserRestAdapter({
      accountId: cfAccountId,
      token: cfToken,
      ...(fetchImpl ? { fetchImpl } : {}),
    }));
  }
  if (env.BROWSER) return new BrowserBindingPhotographer(env.BROWSER);
  return null;
}

/** Reads public identity issuer metadata without obtaining a runtime transport or invoking Root. */
export function apiIdentitySettingsOf(
  env: Pick<IPortableApiEnv, 'IDENTITY_ISSUER'>,
  options?: { readonly allowHttpLocal?: boolean },
): { readonly issuer: string | null } {
  const raw = (env.IDENTITY_ISSUER ?? '').trim();
  if (!raw) return { issuer: null };
  try {
    const url = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const protocolOk = url.protocol === 'https:' || (options?.allowHttpLocal === true && url.protocol === 'http:' && local);
    return { issuer: protocolOk && !url.username && !url.password && !url.search && !url.hash ? raw : null };
  } catch {
    // fallback: malformed IDENTITY_ISSUER omits public issuer metadata
    return { issuer: null };
  }
}

/** Computes event-local authorization providers for an API project + palette release target. */
export function apiAuthorizationProvidersOf(
  ...args: [
    projectProviders: readonly IStoreConnector[],
    publishTargetsRaw: string | undefined,
    platformCodeRaw: string | undefined,
    record: IProjectRecord,
  ]
): readonly IStoreConnector[] {
  const [projectProviders, publishTargetsRaw, platformCodeRaw, record] = args;
  const targets = parsePublishTargets(publishTargetsRaw);
  const template = parsePaletteTemplate(publishTargetsRaw);
  const primary = targets.get('platform')?.providers ?? projectProviders;
  const sources: IStoreConnector[] = primary.map((provider) => ({ ...provider, source: 'host' }));
  const base = (platformCodeRaw ?? '').trim();
  if (base) sources.unshift({ name: 'platform', source: 'host', store: 'public-code', intent: 'read', connector: { transport: 'web', url: base } });
  const grouped = new Map<string, string[]>();
  for (const brand of record.palettes ?? []) {
    const owner = record.paletteOwners?.[brand] ?? record.subdomain;
    if (owner === 'platform' && brand === '@mosetta/platform') continue;
    const list = grouped.get(owner) ?? [];
    list.push(brand);
    grouped.set(owner, list);
  }
  for (const [owner, brands] of grouped) {
    for (const provider of template ? paletteTarget(template, brands[0], owner).providers : []) {
      sources.push({ ...provider, source: owner, palettes: brands });
    }
  }
  return sources;
}

function readOnlyCodeProject(project: IProjectConfig): IProjectConfig {
  const providers = project.providers.map((provider) => ['public-code', 'private-code'].includes(provider.store)
    ? { ...provider, intent: 'read' as const }
    : provider);
  if (!providers.length) throw new ProjectConfigError('PROVIDERS (the API\'s own stores) is not set');
  return { ...project, providers };
}

function sitesConfigOf(env: IPortableApiEnv, projectRegistry: IProjectRegistry | null): IPortableSitesConfig | null {
  const projectsDomain = (env.PROJECTS_DOMAIN ?? '').trim().toLowerCase();
  const platformCode = (env.PLATFORM_CODE ?? '').trim();
  if (!projectsDomain || !platformCode || !projectRegistry) return null;
  return { projectsDomain, platformCode, paletteFrameworkVersion: env.PALETTE_FRAMEWORK_VERSION, registry: projectRegistry, platform: env.PLATFORM ?? null, browser: apiPhotographerOf(env) };
}

/** Assembles a portable API config from env + Layer 1 ports. */
export function portableApiConfigOf(env: IPortableApiEnv, ports: IApiPorts): IPortableApiConfig {
  const project = readOnlyCodeProject(ports.project);
  const projectRegistry = ports.registryDb ? new SqlRegistry(ports.registryDb) : null;
  const template = parsePaletteTemplate(env.PUBLISH_TARGETS);
  const targets = parsePublishTargets(env.PUBLISH_TARGETS);
  const permissionCatalogues = ports.storeFetch ? new ProjectPermissionCatalogues(ports.storeFetch) : projectPermissions;
  const permissions = (record: IProjectRecord): Promise<readonly IOperationDefinition[]> => permissionCatalogues.read(
    apiAuthorizationProvidersOf(ports.project.providers, env.PUBLISH_TARGETS, env.PLATFORM_CODE, record),
    record.disabledDistributions,
  );
  return {
    project,
    storeFetch: ports.storeFetch,
    targets,
    projectRegistry,
    cabinetProjectId: (env.CABINET_PROJECT ?? '').trim() || null,
    operatorPermission: (env.OPERATOR_PERMISSION ?? '').trim() || null,
    identityIssuer: apiIdentitySettingsOf(env, { allowHttpLocal: ports.allowHttpLocalIssuer }).issuer,
    palettes: template && projectRegistry ? { template, registry: projectRegistry, permissions } : null,
    namespace: (env.API_NAMESPACE ?? '').trim() || '@mosetta/api',
    sites: sitesConfigOf(env, projectRegistry),
    builder: ports.builder ?? null,
    registry: (env.NPM_REGISTRY ?? '').trim() || ports.defaultNpmRegistry || DEFAULT_API_NPM_REGISTRY,
  };
}

/** Portable migration target builder over a Layer 1 `open` RPC callback. */
export function portableApiMigrationTargetOf(
  env: Pick<IPortableApiEnv, 'CABINET_PROJECT' | 'OPERATOR_PERMISSION' | 'PROJECTS_DOMAIN'>,
  open: (() => IDatabaseRpc) | null,
): IApiMigrationTarget | null {
  const cabinetProjectId = env.CABINET_PROJECT?.trim();
  const operatorPermission = env.OPERATOR_PERMISSION?.trim();
  if (!cabinetProjectId || !operatorPermission || !open) return null;
  return { projectsDomain: env.PROJECTS_DOMAIN, cabinetProjectId, operatorPermission, open };
}

/** Portable CodeIo config builder for API publishing + palette management. */
export function portableApiCodeIoConfigOf(options: {
  readonly env: IPortableApiEnv;
  readonly database: ISqlDatabase | null;
  readonly configured: IPortableApiConfig;
  readonly rawProjectProviders: readonly IStoreConnector[];
  readonly verifier: AccessPassVerifier;
  readonly ttlMs: number;
}): IApiCodeIoConfig {
  const { env, database, configured, rawProjectProviders, verifier, ttlMs } = options;
  if (!database || !configured.cabinetProjectId) throw new IdentityError('INVALID_CONFIG');
  const compiled = env.ROOT_SOURCE_DEPLOYMENT;
  const apiPrivate = env.ROOT_SOURCE_MODE === 'origin'
    ? configured.project.providers.find((p) => p.store === 'private-code' && !p.source)
    : undefined;
  const escapedNs = configured.namespace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sources = apiPrivate
    ? new OriginSourcePolicies(() => database, [{
      slot: 'platform',
      storePrefix: new ConnectorHandle(apiPrivate).urlFor(''),
      modulePattern: new RegExp(`^${escapedNs}@[^/]+/code/server$`),
    }])
    : compiled
      ? new RootSourcePolicies(() => new SqlRootSourcePolicies(database), compiled)
      : { bind: () => Promise.resolve(null), check: () => Promise.reject(new IdentityError('FORBIDDEN')) };
  return {
    captures: new Map(),
    database,
    verifier,
    ttlMs,
    storeFetch: configured.storeFetch,
    providers: (project) => apiAuthorizationProvidersOf(rawProjectProviders, env.PUBLISH_TARGETS, env.PLATFORM_CODE, project),
    permissions: new ProjectPermissionCatalogues(configured.storeFetch ?? fetch, Date.now, ttlMs),
    cabinetProjectId: configured.cabinetProjectId,
    operatorPermission: configured.operatorPermission,
    sources,
    retiredCodeStores: (subdomain) => configured.palettes && paletteTarget(configured.palettes.template, subdomain, subdomain).providers,
    target: (project, name) => {
      if (project.status !== 'active' || project.ready !== true) return null;
      const target = name.startsWith('palettes/') && configured.palettes
        ? paletteTarget(configured.palettes.template, name.slice(9), project.subdomain)
        : project.id === configured.cabinetProjectId ? configured.targets.get(name) : null;
      if (!target || target.name !== name) return null;
      const pub = target.providers.find((one) => one.store === 'public-code');
      const priv = target.providers.find((one) => one.store === 'private-code');
      return pub && priv ? { public: pub, private: priv } : null;
    },
  };
}
