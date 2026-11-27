import { CONTENT_COMMAND_PATH, createContentSchemas, PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { ITranslator } from '@mosetta/content/i18n';
import { PREVIEW_OPEN_PATH } from '@mosetta/content/preview';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import { installationRepositories } from '@mosetta/github';
import type { IGithubApp } from '@mosetta/github';
import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import { ProjectAllowances } from '@mosetta/identity/authorization';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { withBoundedBrowserCaching } from '@mosetta/server/browserCaching';
import { FactoryGate } from '@mosetta/server/factoryGate';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import { ServerTiming, withServerTiming } from '@mosetta/server/serverTiming';
import { useCapabilityFetch } from '@mosetta/server/storeCapability';
import type { IHostContext, IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import type { IWorkerLoader } from '@mosetta/server/types';
import { ConnectorHandle, publicBaseOf, StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import {
  CachedRegistry,
  ProjectScopeRegistry,
  SqlGithubInstallations,
  SqlProjectResourceCatalogues,
  SqlRegistry,
} from '@mosetta/tenancy';
import type {
  IGithubInstallations,
  IProjectMediaStorageBinding,
  IProjectRecord,
  IProjectRegistry,
  IProjectTemplateEntry,
  ISqlDatabase,
} from '@mosetta/tenancy';
import { rootContentController } from '../authorities/content/contentRuntime';
import { rebuildProjectManifests } from '../authorities/content/manifestSync';
import { personalPlatformRuntimeOf } from '../authorities/personal/personalPlatform';
import type { IPersonalPlatformConfig } from '../authorities/personal/personalPlatform';
import type { IPortableProjectCreationRuntime } from '../authorities/platform/platformCreation';
import { rootProjectRetirement } from '../authorities/platform/projectRetirement';
import { PlatformInternalHttp } from '../authorities/platformInternalHttp';
import { issuePreview, openPreview, previewFetch } from '../authorities/previewAuthority';
import type { IRootPreviewConfig, IRootPreviewReadConfig } from '../authorities/previewAuthority';
import { portableProjectMemoryController } from '../authorities/projectMemory/projectMemoryRuntime';
import { MaterializedProjectAuthorization } from '../authorities/resourceAuthority';
import { captureResourceRead, resourceReadFetch } from '../authorities/resourceReadRuntime';
import type { IRootResourceRuntimeConfig } from '../authorities/resourceRuntime';
import { rootSiteIconController } from '../authorities/siteIcon/siteIconRuntime';
import { extendRootSourceDeployment } from '../authorities/sourcePolicy';
import type { IOriginSourceRule, IRootSourceDeployment } from '../authorities/sourcePolicy';
import { RegistryIdentityConsent, RegistryProjectAuthorization } from '../authorization/projectAuthorization';
import type { IProjectAuthorizationBinding } from '../authorization/projectAuthorization';
import { PROJECT_AUTHORIZATION_PREFIX, ProjectAuthorizationHttp } from '../authorization/projectAuthorizationHttp';
import { hostPreviewOf } from '../bridges/hostPreview';
import { PLATFORM_INTERNAL_PREFIX } from '../bridges/internalProps';
import type { IMediaAuthorityProps, IPreviewInvocationProps, IResourceReadInvocationProps } from '../bridges/internalProps';
import type { IRootPersonalInvocationProps } from '../bridges/personalAuthorityPort';
import type { IRootPlatformAuthorityBinding } from '../bridges/platformAuthorityPort';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import type { IRootSourceAdmission, IRootSourcePolicyPort, TRootSourceSlot } from '../bridges/sourcePolicyPort';
import type { IMembersHere } from '../doors/members';
import { closedTo } from '../host/addressGate';
import { callerOutboundRequest } from '../host/callerOutbound';
import type { ICallerOutboundProps } from '../host/callerOutbound';
import { opensSharedView, PREVIEW_SHARE_PATH } from '../host/gateKeeper';
import { edgeCache } from '../host/host';
import { hostTelemetryOf } from '../host/hostTelemetry';
import type { ITelemetryEnv } from '../host/hostTelemetry';
import { DEFAULT_EDIT_PAGES, hostMediaPath } from '../host/hostConfigTypes';
import type { IDefaultService, IHostConfig, IHostTelemetry, IRateLimiter } from '../host/hostConfigTypes';
import { hostExecutionOf } from '../host/hostExecution';
import type { TPeople } from '../host/people';
import { personalExecutionOf } from '../host/personalExecution';
import { platformAttachmentOf, platformAuthorityFetch } from '../host/platformExecution';
import {
  INTERNAL_SECRET_HEADER,
  IdentityReplies,
  identityFailureResponse,
} from '../internal/internalAuth';
import type { IHttpFetcher } from '../internal/internalAuth';
import { PortablePlatformAuthority } from '../orchestrators/platformAuthority';
import type { IPlatformStartServices } from '../orchestrators/platformStart';
import { projectPermissions } from '../permissions/projectPermissions';
import type { IPalettesHere } from '../platform/palettesSwitch';
import { PROJECT_PATH, serveProject } from '../platform/project';
import type { IProjectConfig } from '../platform/project';
import { contentStoreOf, palettesKeyOf, providersFor } from '../platform/provisioning';
import type { IPlatformDistribution } from '../platform/provisioning';
import { RegistrySchemaNotReady } from '../platform/registryDatabase';
import type { IRepositoryReach } from '../platform/resources';
import { apiOriginOf, identityAccountUrlOf, subdomainOf, withApiInternalSecret } from './hostWiring';
export { apiOriginOf, subdomainOf, withApiInternalSecret } from './hostWiring';
import type { IStandaloneHostIdentity } from './hostWiring';
import { platformDistributions } from './projectWiring';

export class PlatformConfigError extends Error {}

/** Trusted operator data; never taken from an application config or request. */
export interface IRootProjectTemplateData {
  readonly templateSubdomain: string;
  readonly templateEntities: readonly IProjectTemplateEntry[];
  readonly configurationId: string;
  readonly storageBucket: string | null;
  readonly newcomerLimit: number;
}

/** Portable shared-platform environment fields (zero Cloudflare/DO bindings). */
export interface IPortablePlatformEnv extends ITelemetryEnv {
  readonly CABINET_PROJECT?: string;
  readonly ROOT_PROJECT_TEMPLATE?: IRootProjectTemplateData;
  readonly ROOT_SOURCE_POLICIES?: IRootSourcePolicies;
  readonly ROOT_SOURCE_DEPLOYMENT?: IRootSourceDeployment;
  readonly ROOT_SOURCE_DEPLOYMENT_EXTENSION?: IRootSourceDeployment;
  readonly ROOT_SOURCE_MODE?: string;
  readonly LOADER?: IWorkerLoader;
  readonly ALLOWED_IPS?: string;
  readonly PLATFORM_PROVIDERS?: string;
  readonly PROJECTS_SESSION_SECRET?: string;
  readonly DEFAULT_SERVICES?: string;
  readonly AUTH_ORIGIN?: string;
  readonly IDENTITY_ISSUER?: string;
  readonly IDENTITY_INTERNAL_SECRET?: string;
  readonly PROJECTS_DOMAIN?: string;
  readonly PLATFORM_DOMAIN?: string;
  readonly CABINET_ORIGIN?: string;
  readonly EDIT_PAGES?: string;
  readonly GITHUB_APP_ID?: string;
  readonly GITHUB_APP_PRIVATE_KEY?: string;
  readonly API?: IHttpFetcher;
  /** Optional explicit public API origin override (e.g. `http://api.local:8787` on dev/VPS). */
  readonly API_ORIGIN?: string;
}

export interface IPortablePlatformConfig {
  readonly projectsDomain: string;
  readonly defaultServices?: readonly IDefaultService[];
  readonly platformDomain: string | null;
  readonly cabinetOrigin: string | null;
  readonly registry: IProjectRegistry;
  readonly githubInstallations: IGithubInstallations;
  readonly secrets: ProjectSecrets | null;
  readonly storeTemplate: readonly unknown[];
  readonly sessionSecret: string | null;
  readonly authOrigin: string | null;
  readonly accountUrl?: string | null;
  readonly editPages: readonly string[];
  readonly loader: IWorkerLoader | null;
  readonly translator: ITranslator | null;
  readonly githubApp: IGithubApp | null;
  readonly publicActions: IRateLimiter | null;
  readonly api: IHttpFetcher | null;
  /** Optional explicit API origin override; defaults to `${scheme}://api.${platformDomain}`. */
  readonly apiOrigin?: string | null;
  /** Invalidates any short-TTL public project cache entry for the given subdomain. */
  readonly invalidatePublicProject?: (subdomain: string) => void;
  /** Optional shared telemetry sink/reader configured from TELEMETRY_INGEST_URL/SECRET. */
  readonly telemetry?: IHostTelemetry | null;
}

export interface IPlatformPorts {
  readonly registryDb: ISqlDatabase | null;
  readonly translator?: ITranslator | null;
  readonly publicActions?: IRateLimiter | null;
  readonly secrets?: ProjectSecrets | null;
  /** Optional cache key object (e.g. DB binding) for short-TTL public project record caching. */
  readonly cacheBinding?: object | null;
  readonly cacheScopeKey?: string;
  /** Public URL scheme for derived origins (default: `'https'`). */
  readonly scheme?: 'http' | 'https';
  readonly telemetryFlushIntervalMs?: number;
}

export const platformAddressListOf = (env: Pick<IPortablePlatformEnv, 'ALLOWED_IPS'>): string | undefined => env.ALLOWED_IPS;
export const platformInternalSecretOf = (env: Pick<IPortablePlatformEnv, 'IDENTITY_INTERNAL_SECRET'>): string | undefined => env.IDENTITY_INTERNAL_SECRET;
export const platformPreviewKeyOf = (env: Pick<IPortablePlatformEnv, 'PROJECTS_SESSION_SECRET'>): string | undefined => env.PROJECTS_SESSION_SECRET;
export const platformSourcePoliciesOf = (env: Pick<IPortablePlatformEnv, 'ROOT_SOURCE_POLICIES'>): IRootSourcePolicies | undefined => env.ROOT_SOURCE_POLICIES;

/** Parses the store template from `PLATFORM_PROVIDERS`. */
export function parseStoreTemplate(raw: string | undefined): readonly unknown[] {
  let template: unknown;
  try {
    template = JSON.parse(raw ?? '');
  } catch (e) {
    throw new PlatformConfigError(`PLATFORM_PROVIDERS is not JSON: ${String((e as Error).message)}`);
  }
  if (!Array.isArray(template) || !template.length) throw new PlatformConfigError('PLATFORM_PROVIDERS holds no entry');
  return template;
}

/** Parses `DEFAULT_SERVICES` JSON configuration. */
export function defaultServicesOf(raw: string | undefined): IDefaultService[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PlatformConfigError('DEFAULT_SERVICES is not JSON: [{"publisher": "https://…", "brand": "…"}]');
  }
  if (
    !Array.isArray(parsed)
    || !parsed.every((s: { publisher?: unknown; brand?: unknown }) => typeof s?.publisher === 'string'
      && /^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(s.publisher)
      && typeof s.brand === 'string'
      && /^[a-z][a-z0-9-]{0,54}$/.test(s.brand))
  ) {
    throw new PlatformConfigError('DEFAULT_SERVICES: a list of {"publisher": "<a site\'s origin>", "brand": "<its palette>"}');
  }
  return (parsed as IDefaultService[]).map(({ publisher, brand }) => ({ publisher, brand }));
}

// Value-only short-TTL cache of active public project records for anonymous GET/HEAD traffic.
// Never retains Promises, RPC stubs, or authenticated/workbench/mutation state across requests.
const PUBLIC_PROJECT_TTL_MS = 5_000;
const publicProjectRecords = new WeakMap<object, Map<string, { readonly at: number; readonly value: IProjectRecord }>>();

export function publicRegistryFor(
  registryDb: ISqlDatabase,
  cacheBinding?: object | null,
  scopeKey = 'db',
): IProjectRegistry {
  const inner = new CachedRegistry(new SqlRegistry(registryDb));
  if (!cacheBinding) return inner;
  let records = publicProjectRecords.get(cacheBinding);
  if (!records) {
    records = new Map();
    publicProjectRecords.set(cacheBinding, records);
  }
  const bySubdomain = async (subdomain: string): Promise<IProjectRecord | null> => {
    const cacheKey = `${scopeKey}\0${subdomain}`;
    const now = Date.now();
    const hit = records.get(cacheKey);
    if (hit && now - hit.at < PUBLIC_PROJECT_TTL_MS) return hit.value;
    const loaded = await inner.bySubdomain(subdomain);
    if (loaded && loaded.status === 'active' && loaded.ready === true) {
      if (records.size >= 256) records.delete(records.keys().next().value!);
      records.set(cacheKey, { at: now, value: loaded });
    } else {
      records.delete(cacheKey);
    }
    return loaded;
  };
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'bySubdomain') return bySubdomain;
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export function invalidatePublicProjectRecord(
  cacheBinding: object | null | undefined,
  subdomain: string,
  scopeKey?: string,
): void {
  if (!cacheBinding) return;
  const records = publicProjectRecords.get(cacheBinding);
  if (!records) return;
  if (scopeKey !== undefined) {
    records.delete(`${scopeKey}\0${subdomain}`);
    return;
  }
  const suffix = `\0${subdomain}`;
  for (const key of [...records.keys()]) {
    if (key.endsWith(suffix)) records.delete(key);
  }
}

/** Assembles a portable shared-platform config from env + Layer 1 ports. */
export function portablePlatformConfigOf(
  env: IPortablePlatformEnv,
  ports: IPlatformPorts,
  options?: { readonly freshRegistry?: boolean },
): IPortablePlatformConfig {
  if (!ports.registryDb) {
    throw new PlatformConfigError('the project registry is not bound: REGISTRY_DATABASE, or REGISTRY_OBJECT with explicit REGISTRY_OBJECT_NAME');
  }
  const projectsDomain = (env.PROJECTS_DOMAIN ?? '').trim().toLowerCase();
  if (!projectsDomain) throw new PlatformConfigError('PROJECTS_DOMAIN is not set');
  const storeTemplate = parseStoreTemplate(env.PLATFORM_PROVIDERS);
  const editPages = (env.EDIT_PAGES ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  const scheme = ports.scheme ?? 'https';
  const platformDomain = (env.PLATFORM_DOMAIN ?? '').trim().toLowerCase() || null;
  return {
    projectsDomain,
    defaultServices: defaultServicesOf(env.DEFAULT_SERVICES),
    platformDomain,
    cabinetOrigin: (env.CABINET_ORIGIN ?? '').trim().replace(/\/+$/, '')
      || (platformDomain ? `${scheme}://${platformDomain}` : null),
    registry: options?.freshRegistry
      ? new CachedRegistry(new SqlRegistry(ports.registryDb))
      : publicRegistryFor(ports.registryDb, ports.cacheBinding, ports.cacheScopeKey),
    invalidatePublicProject: ports.cacheBinding
      ? (subdomain) => invalidatePublicProjectRecord(ports.cacheBinding, subdomain, ports.cacheScopeKey)
      : undefined,
    githubInstallations: new SqlGithubInstallations(ports.registryDb),
    secrets: ports.secrets ?? null,
    storeTemplate,
    sessionSecret: env.PROJECTS_SESSION_SECRET || null,
    authOrigin: (env.AUTH_ORIGIN ?? '').replace(/\/+$/, '') || null,
    accountUrl: identityAccountUrlOf(env),
    editPages: editPages.length ? editPages : DEFAULT_EDIT_PAGES,
    loader: env.LOADER ?? null,
    translator: ports.translator ?? null,
    publicActions: ports.publicActions ?? null,
    api: env.API ?? null,
    apiOrigin: (env.API_ORIGIN ?? '').trim().replace(/\/+$/, '') || null,
    githubApp: env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY
      ? { appId: env.GITHUB_APP_ID.trim(), privateKey: env.GITHUB_APP_PRIVATE_KEY }
      : null,
    telemetry: hostTelemetryOf(env, { flushIntervalMs: ports.telemetryFlushIntervalMs }),
  };
}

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
      return (await Promise.all(own.map((i) => installationRepositories(app, i.installationId)))).flat();
    },
    connect: (back) => at('connect', back),
    add: (back) => at('add', back),
  };
}

function membersOf(
  platform: Pick<IPortablePlatformConfig, 'registry' | 'storeTemplate'>,
  project: IProjectRecord,
): IMembersHere {
  const { registry } = platform;
  return {
    state: () => registry.roleState(project.id),
    members: () => registry.members(project.id),
    scopes: () => registry.scopes(project.id),
    permissions: () => projectPermissions.read(providersFor(platform.storeTemplate, project), project.disabledDistributions),
    change: (revision, actor, change, operations) => registry.changeRoles(project.id, revision, actor, change, operations),
  };
}

const knownPalettes = new Map<string, () => Promise<readonly IPlatformDistribution[]>>();

function palettesOf(
  platform: Pick<IPortablePlatformConfig, 'registry'>,
  project: IProjectRecord,
  codeBase: string,
): IPalettesHere {
  const base = codeBase.endsWith('/') ? codeBase : `${codeBase}/`;
  let known = knownPalettes.get(base);
  if (!known) {
    known = platformDistributions(base);
    knownPalettes.set(base, known);
  }
  return {
    known,
    disabled: project.disabledDistributions ?? [],
    set: (disabled) => platform.registry.setDisabledDistributions(project.id, disabled),
  };
}

/** Derives a project's runtime config from the shared platform config and project record. */
export function projectConfigFor(
  platform: IPortablePlatformConfig,
  project: IProjectRecord,
  host: string,
  people: TPeople,
  ports?: {
    readonly databaseGrant?: IHostConfig['databaseGrant'];
    readonly clientIp?: IHostConfig['clientIp'];
    readonly scheme?: 'http' | 'https';
  },
): IProjectConfig {
  const providers = providersFor(platform.storeTemplate, project);
  const codeBase = publicBaseOf(providers);
  const scheme = ports?.scheme ?? 'https';
  const api = apiOriginOf(platform, scheme);
  return {
    providers,
    providerOrigin: publicBaseOf(providers),
    publicOrigin: project.publicOrigin ?? `${scheme}://${host}`,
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
    telemetry: platform.telemetry ?? null,
    palettes: codeBase ? palettesOf(platform, project, codeBase) : null,
    members: membersOf(platform, project),
    scopes: {
      state: () => platform.registry.roleState(project.id),
      scopes: () => platform.registry.scopes(project.id),
      permissions: () => projectPermissions.read(providersFor(platform.storeTemplate, project), project.disabledDistributions),
      change: (revision, actor, change, operations) => new ProjectScopeRegistry(platform.registry, operations).change(project.id, revision, actor, change),
    },
    siteCode: api ? { api, palette: project.namespace } : null,
    defaultServices: platform.defaultServices ?? [],
    composition: {
      attach: (connection) => platform.registry.attachServed(project.id, connection.brand, connection.publisher),
      detach: (brand) => platform.registry.detachServed(project.id, brand),
    },
    disabledDistributions: project.disabledDistributions ?? [],
    databaseGrant: ports?.databaseGrant,
    clientIp: ports?.clientIp,
  };
}

/** Redirect descriptor for a project moved from `<site>.<platformDomain>` to `<site>.<projectsDomain>`. */
export function movedAddress(
  url: URL,
  projectsDomain: string,
  platformDomain: string | null,
  scheme: 'http' | 'https' = 'https',
): { subdomain: string; location: string } | null {
  if (!platformDomain) return null;
  const subdomain = subdomainOf(url.hostname, platformDomain);
  return subdomain ? { subdomain, location: `${scheme}://${subdomain}.${projectsDomain}${url.pathname}${url.search}` } : null;
}

const ORIGIN_POLICY_PROBE_PROJECT: IProjectRecord = {
  id: 'origin-policy-probe',
  subdomain: 'cabinet',
  namespace: 'cabinet',
  status: 'active',
  mode: 'shared',
  storage: { bucket: null, prefix: 'projects/origin-policy-probe/' },
  palettes: ['cabinet'],
  servedPalettes: [],
  disabledDistributions: [],
  publicOrigin: null,
  createdAt: '',
  ready: true,
};

const EDITOR_CONTENT_MODULE_RE = /^_ns_mosetta-editor_t_server_n_(?:content|memory)_v_[0-9_]+$/;
const EDITOR_MEMORY_MODULE_RE = /^_ns_mosetta-editor_t_server_n_memory_v_[0-9_]+$/;
const CABINET_PLATFORM_MODULE_RE = /^_ns_cabinet_t_server_n_[A-Za-z0-9_-]+_v_[0-9_]+$/;

export function platformOriginRulesOf(
  rootSourceMode: string | undefined,
  platformProviders: string | undefined,
): readonly IOriginSourceRule[] | undefined {
  if (rootSourceMode !== 'origin' || !platformProviders) return undefined;
  const providers = providersFor(parseStoreTemplate(platformProviders), ORIGIN_POLICY_PROBE_PROJECT);
  const rules: IOriginSourceRule[] = [];
  const platformPrivate = providers.find((p) => p.store === 'private-code' && !p.source);
  if (platformPrivate) {
    const storePrefix = new ConnectorHandle(platformPrivate).urlFor('');
    rules.push(
      { slot: 'content', storePrefix, modulePattern: EDITOR_CONTENT_MODULE_RE },
      { slot: 'personal', storePrefix, modulePattern: EDITOR_MEMORY_MODULE_RE },
    );
  }
  const cabinetPrivate = providers.find((p) => p.store === 'private-code' && p.source === 'cabinet');
  if (cabinetPrivate) {
    const storePrefix = new ConnectorHandle(cabinetPrivate).urlFor('');
    rules.push({ slot: 'platform', storePrefix, provider: 'cabinet', modulePattern: CABINET_PLATFORM_MODULE_RE });
  }
  return rules.length ? rules : undefined;
}

/** Event-only source policy + primary DB config for personal/platform authorities. */
export function personalPlatformConfigOf(
  env: Pick<IPortablePlatformEnv, 'ROOT_SOURCE_MODE' | 'PLATFORM_PROVIDERS' | 'ROOT_SOURCE_DEPLOYMENT' | 'ROOT_SOURCE_DEPLOYMENT_EXTENSION'>,
  openDatabase: () => ISqlDatabase | null,
): IPersonalPlatformConfig {
  const originRules = platformOriginRulesOf(env.ROOT_SOURCE_MODE, env.PLATFORM_PROVIDERS);
  return {
    compiled: originRules ? undefined : extendRootSourceDeployment(env.ROOT_SOURCE_DEPLOYMENT, env.ROOT_SOURCE_DEPLOYMENT_EXTENSION),
    originRules,
    database: openDatabase,
  };
}

export function platformContentSourcePolicyOf(
  env: Pick<IPortablePlatformEnv, 'ROOT_SOURCE_MODE' | 'PLATFORM_PROVIDERS' | 'ROOT_SOURCE_DEPLOYMENT' | 'ROOT_SOURCE_DEPLOYMENT_EXTENSION'>,
  openDatabase: () => ISqlDatabase | null,
): IRootSourcePolicyPort | undefined {
  return personalPlatformRuntimeOf(personalPlatformConfigOf(env, openDatabase))?.policies();
}

export interface IPortablePlatformAuthorityContext {
  readonly database: ISqlDatabase;
  readonly platform: IPortablePlatformConfig;
  readonly verifier: AccessPassVerifier;
  readonly ttlMs: number;
  readonly sourcePolicy?: IRootSourcePolicyPort;
  readonly contentFetch: typeof fetch;
  readonly internalDatabase: (projectId: string) => IDatabaseRpc | null;
}

export function portablePlatformContentFor(
  projectId: string,
  ctx: Pick<IPortablePlatformAuthorityContext, 'database' | 'platform' | 'verifier' | 'ttlMs' | 'sourcePolicy' | 'contentFetch'>,
  source?: IRootSourceAdmission,
) {
  return rootContentController(projectId, {
    database: ctx.database,
    ttlMs: ctx.ttlMs,
    verifier: ctx.verifier,
    providers: (project) => providersFor(ctx.platform.storeTemplate, project),
    permissions: projectPermissions,
    schemas: createContentSchemas(serverSchemaBuilder),
    sourcePolicy: ctx.sourcePolicy,
    fetch: ctx.contentFetch,
  }, source);
}

export function portablePlatformProjectMemoryFor(
  projectId: string,
  ctx: IPortablePlatformAuthorityContext,
  source: IRootSourceAdmission,
) {
  if (!ctx.sourcePolicy) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return portableProjectMemoryController(projectId, {
    database: ctx.database,
    verifier: ctx.verifier,
    providers: (project) => providersFor(ctx.platform.storeTemplate, project),
    permissions: projectPermissions,
    internalDatabase: ctx.internalDatabase,
    sourcePolicy: ctx.sourcePolicy,
    ttlMs: ctx.ttlMs,
    repositories: repositoryReachOf(ctx.platform),
  }, source);
}

export function portablePlatformResourceReadConfig(
  ctx: Pick<IPortablePlatformAuthorityContext, 'database' | 'platform' | 'verifier' | 'ttlMs'>,
): IRootResourceRuntimeConfig {
  return {
    database: ctx.database,
    verifier: ctx.verifier,
    ttlMs: ctx.ttlMs,
    providers: (project) => providersFor(ctx.platform.storeTemplate, project),
    permissions: projectPermissions,
  };
}

export function portablePlatformSiteIconFor(
  projectId: string,
  ctx: Pick<IPortablePlatformAuthorityContext, 'database' | 'platform' | 'verifier' | 'ttlMs' | 'sourcePolicy' | 'contentFetch'>,
  source?: IRootSourceAdmission,
) {
  return rootSiteIconController(projectId, {
    database: ctx.database,
    ttlMs: ctx.ttlMs,
    verifier: ctx.verifier,
    providers: (project) => providersFor(ctx.platform.storeTemplate, project),
    permissions: projectPermissions,
    sourcePolicy: ctx.sourcePolicy,
    fetch: ctx.contentFetch,
  }, source);
}

export function portablePlatformPreviewReadConfigOf(
  database: ISqlDatabase,
  platform: Pick<IPortablePlatformConfig, 'storeTemplate'>,
  ticketKey: string,
): IRootPreviewReadConfig {
  return {
    database,
    ticketKey,
    providers: (project) => providersFor(platform.storeTemplate, project),
  };
}

export function portablePlatformPreviewConfigOf(
  ctx: Pick<IPortablePlatformAuthorityContext, 'database' | 'platform' | 'verifier' | 'ttlMs'>,
  ticketKey: string,
): IRootPreviewConfig {
  return { ...portablePlatformResourceReadConfig(ctx), ticketKey };
}

export interface IPortablePlatformControlOptions {
  readonly database: ISqlDatabase | null;
  readonly cabinetProjectId: string | undefined;
  readonly hasSourcePolicyConfig: boolean;
  readonly policies: () => IRootSourcePolicyPort | undefined;
  readonly platform: () => IPortablePlatformConfig;
  readonly verifier: () => AccessPassVerifier;
  readonly ttlMs: () => number;
  readonly contentFetch: () => typeof fetch;
  readonly internalDatabase: (projectId: string) => IDatabaseRpc | null;
  readonly hasInternalDatabase: boolean;
  readonly templateData: IRootProjectTemplateData | undefined;
  readonly createMediaBinding: (project: IProjectRecord, providers: readonly IStoreConnector[]) => Promise<IProjectMediaStorageBinding>;
  readonly assertPublishedMedia: (database: ISqlDatabase, projectId: string, document: unknown) => Promise<void>;
  readonly internalMigrations: IPortableProjectCreationRuntime['internalMigrations'];
  readonly startServices?: IPlatformStartServices;
}

/** Portable Root platform control authority (cabinet project creation, retirement, settings, start). */
export function portablePlatformControlAuthorityOf(options: IPortablePlatformControlOptions): IRootPlatformAuthorityBinding | undefined {
  const database = options.database;
  const cabinetProjectId = options.cabinetProjectId?.trim();
  if (!database || !cabinetProjectId || !options.hasSourcePolicyConfig) return undefined;
  return new PortablePlatformAuthority(options.policies, () => {
    const platform = options.platform();
    const sourcePolicy = options.policies();
    if (!sourcePolicy) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const contentFetch = options.contentFetch();
    const base = {
      database,
      verifier: options.verifier(),
      ttlMs: options.ttlMs(),
      providers: (project: IProjectRecord) => providersFor(platform.storeTemplate, project),
      permissions: projectPermissions,
      internalDatabase: options.internalDatabase,
      sourcePolicy,
      fetch: contentFetch,
    };
    const configured = options.templateData;
    const templateSubdomain = configured?.templateSubdomain ?? 'template';
    const provisioning = {
      registry: new SqlRegistry(database),
      templateSubdomain,
      projectsDomain: platform.projectsDomain,
      platformDomain: platform.platformDomain,
      newcomerLimit: configured?.newcomerLimit ?? 0,
      supportsRetirement: true,
      contentOf: (project: IProjectRecord) => contentStoreOf(platform.storeTemplate, project, contentFetch),
      distributions: async () => {
        const cabinet = await new SqlRegistry(database).byId(cabinetProjectId);
        if (!cabinet || cabinet.status !== 'active' || cabinet.ready !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const publicCode = publicBaseOf(providersFor(platform.storeTemplate, cabinet));
        return publicCode ? platformDistributions(publicCode.endsWith('/') ? publicCode : publicCode + '/')() : [];
      },
    };
    return {
      ...base,
      cabinetProjectId,
      provisioning,
      startServices: options.startServices,
      setting: (module, name) => platform.secrets ? platform.secrets.resolve(cabinetProjectId, 'cabinet', module, name) : Promise.resolve(null),
      creation: (): IPortableProjectCreationRuntime => {
        if (!configured || !options.hasInternalDatabase || !Array.isArray(configured.templateEntities) || !configured.templateEntities.length) {
          throw new IdentityError('INVALID_CONFIG');
        }
        return {
          ...base,
          ...configured,
          createMediaBinding: options.createMediaBinding,
          assertPublishedMedia: options.assertPublishedMedia,
          internalMigrations: options.internalMigrations,
          schemas: createContentSchemas(serverSchemaBuilder),
        };
      },
      removeProject: async (originalPass, project, confirm, source) => {
        const result = await rootProjectRetirement(project.id, originalPass, confirm, {
          ...base,
          cabinetProjectId,
          templateSubdomain,
        }, source);
        platform.invalidatePublicProject?.(project.subdomain);
        return result;
      },
    };
  });
}

/** Portable project authorization source served by platform over secret-guarded internal HTTP. */
export function portableProjectAuthorizationSourceOf(options: {
  readonly database: () => ISqlDatabase | null;
  readonly platform: () => Pick<IPortablePlatformConfig, 'registry' | 'storeTemplate' | 'projectsDomain' | 'platformDomain' | 'cabinetOrigin'>;
}): IProjectAuthorizationBinding {
  const accountCreate = {
    isHuman: async (personId: string): Promise<boolean> => {
      const db = options.database();
      if (!db) return false;
      const row = await db.prepare('SELECT 1 AS ok FROM identities WHERE user_id = ? AND subject IS NOT NULL LIMIT 1').bind(personId).first<{ ok: number }>();
      return row !== null;
    },
  };
  const consentOf = (): RegistryIdentityConsent => {
    const config = options.platform();
    return new RegistryIdentityConsent(config.registry, (project) => providersFor(config.storeTemplate, project), projectPermissions, config, accountCreate);
  };
  return {
    async mutationSnapshot(personId, projectId) {
      if (!ProjectAllowances.isId(personId) || !ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_REQUEST');
      const db = options.database();
      if (!db) throw new IdentityError('INVALID_CONFIG');
      const config = options.platform();
      const catalogues = new SqlProjectResourceCatalogues(db);
      const source = await catalogues.source(projectId);
      if (source.project.status !== 'active' || source.project.ready !== true || !source.sourceKey) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return new MaterializedProjectAuthorization(
        catalogues,
        new SqlRegistry(db),
        source.sourceKey,
        (project) => providersFor(config.storeTemplate, project),
        projectPermissions,
      ).read(personId, projectId, true);
    },
    consentTemplates(personId, resource) {
      return consentOf().templates(personId, resource);
    },
    browserOrigin(origin, projectId) {
      return consentOf().browser(origin, projectId);
    },
    async snapshot(personId, projectId, fresh) {
      try {
        if (!ProjectAllowances.isId(personId) || !ProjectAllowances.isId(projectId) || typeof fresh !== 'boolean') {
          throw new IdentityError('INVALID_REQUEST');
        }
        const config = options.platform();
        return await new RegistryProjectAuthorization(
          config.registry,
          (project) => providersFor(config.storeTemplate, project),
          projectPermissions,
          Date.now,
          accountCreate,
        ).read(personId, projectId, fresh);
      } catch {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
    },
  };
}

/** Bounded LRU pool of FactoryGate instances for shared platform hosts. */
export class PlatformRunnerPool {
  private readonly runners = new Map<string, FactoryGate>();

  constructor(private readonly max = 64) {}

  get(key: string, make: () => FactoryGate): FactoryGate {
    let runner = this.runners.get(key);
    if (runner) {
      this.runners.delete(key);
    } else {
      runner = make();
      if (this.runners.size >= this.max) this.runners.delete(this.runners.keys().next().value!);
    }
    this.runners.set(key, runner);
    return runner;
  }
}

export interface IPlatformInternalHttpOptions {
  readonly internalSecret: string | undefined;
  readonly contentSourcePolicy: () => IRootSourcePolicyPort | undefined;
  readonly contentFor: (projectId: string, source?: IRootSourceAdmission) => { handle(request: Request): Promise<Response> };
  readonly siteIconFor: (projectId: string, source?: IRootSourceAdmission) => { handle(request: Request): Promise<Response> };
  readonly projectMemoryFor: (projectId: string, source: IRootSourceAdmission) => { fetch(request: Request): Promise<Response> };
  readonly personalPlatformRuntime: () => ReturnType<typeof personalPlatformRuntimeOf>;
  readonly personalMemoryFetch: (request: Request, props: IRootPersonalInvocationProps, runtime: NonNullable<ReturnType<typeof personalPlatformRuntimeOf>>) => Promise<Response>;
  readonly controlAuthority: () => IRootPlatformAuthorityBinding | undefined;
  readonly resourceReadConfig: () => IRootResourceRuntimeConfig;
  readonly previewConfig: () => IRootPreviewConfig;
  readonly previewReadConfig: () => IRootPreviewReadConfig;
  readonly contentFetch: () => typeof fetch;
  readonly bindMedia: (projectId: string, source: IRootSourceAdmission) => Promise<IMediaAuthorityProps>;
  readonly serveMedia: (request: Request, props?: IMediaAuthorityProps) => Promise<Response>;
  readonly onError?: (error: unknown) => Response;
}

/** Portable builder for the `/internal/platform/*` HTTP server across CF and VPS. */
export function createPlatformInternalHttp(options: IPlatformInternalHttpOptions): PlatformInternalHttp {
  const fail = options.onError ?? identityFailureResponse;
  return new PlatformInternalHttp({
    content: {
      bindContent: (target) => options.contentSourcePolicy()?.bind(target, 'content') ?? Promise.resolve(null),
      command: async (projectId, originalPass, body, source) => {
        try {
          if (!projectId || projectId.length > 512 || body.length > 16 * 1024 * 1024) throw new IdentityError('INVALID_REQUEST');
          const req = new Request('https://content.internal.invalid' + CONTENT_COMMAND_PATH, {
            method: 'POST',
            body,
            headers: originalPass === null ? {} : { authorization: 'Bearer ' + originalPass },
          });
          const res = await options.contentFor(projectId, source).handle(req);
          return { status: res.status, body: await res.json() as unknown };
        } catch (error) {
          const res = fail(error);
          return { status: res.status, body: await res.json() as unknown };
        }
      },
      siteIcon: async (projectId, originalPass, body, source) => {
        try {
          if (!projectId || projectId.length > 512 || body.length > 450000) throw new IdentityError('INVALID_REQUEST');
          const req = new Request('https://content.internal.invalid' + SITE_ICON_COMMAND_PATH, {
            method: 'POST',
            body,
            headers: originalPass === null ? {} : { authorization: 'Bearer ' + originalPass },
          });
          const res = await options.siteIconFor(projectId, source).handle(req);
          return { status: res.status, body: await res.json() as unknown };
        } catch (error) {
          const res = fail(error);
          return { status: res.status, body: await res.json() as unknown };
        }
      },
    },
    projectMemory: {
      bindProjectMemory: (target) => options.contentSourcePolicy()?.bind(target, 'content') ?? Promise.resolve(null),
      command: async (projectId, originalPass, body, source) => {
        try {
          if (!projectId || projectId.length > 512 || body.length > 64 * 1024) throw new IdentityError('INVALID_REQUEST');
          if (!source) throw new IdentityError('FORBIDDEN');
          const req = new Request('https://project-memory.internal.invalid' + PROJECT_MEMORY_PATH, {
            method: 'POST',
            body,
            headers: originalPass === null ? {} : { authorization: 'Bearer ' + originalPass },
          });
          const res = await options.projectMemoryFor(projectId, source).fetch(req);
          return { status: res.status, body: await res.json() as unknown };
        } catch (error) {
          const res = fail(error);
          return { status: res.status, body: await res.json() as unknown };
        }
      },
    },
    personal: {
      admit: (target) => IdentityReplies.capture(async () => {
        const runtime = options.personalPlatformRuntime();
        return runtime ? runtime.policies().bind(target, 'personal') : null;
      }),
      check: (bound) => IdentityReplies.capture(async () => {
        const runtime = options.personalPlatformRuntime();
        if (!runtime || bound.slot !== 'personal') throw new IdentityError('FORBIDDEN');
        await runtime.policies().check(bound);
        return bound;
      }),
      invoke: async (props, request) => {
        try {
          const runtime = options.personalPlatformRuntime();
          if (!runtime) throw new IdentityError('IDENTITY_UNAVAILABLE');
          return await options.personalMemoryFetch(request, props, runtime);
        } catch (error) {
          return fail(error);
        }
      },
    },
    control: {
      admit: (target) => IdentityReplies.capture(async () => {
        const authority = options.controlAuthority();
        return authority ? IdentityReplies.value(await authority.admit(target)) : null;
      }),
      check: (bound) => IdentityReplies.capture(async () => {
        const authority = options.controlAuthority();
        if (!authority) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return IdentityReplies.value(await authority.check(bound));
      }),
      invoke: async (props, request) => {
        try {
          return await platformAuthorityFetch(request, options.controlAuthority(), props);
        } catch (error) {
          return fail(error);
        }
      },
    },
    resourceRead: {
      bind: (projectId, originalPass) => IdentityReplies.capture(() => captureResourceRead(options.resourceReadConfig(), projectId, originalPass)),
      fetch: async (props, request) => {
        try {
          return await resourceReadFetch(options.resourceReadConfig(), props, request, options.contentFetch());
        } catch (error) {
          return fail(error);
        }
      },
    },
    preview: {
      issue: (projectId, pass, selected, expires) => IdentityReplies.capture(() => issuePreview(options.previewConfig(), projectId, pass, selected, expires)),
      open: (projectId, selected, grant) => IdentityReplies.capture(() => openPreview(options.previewReadConfig(), projectId, selected, grant)),
      fetch: async (props, request) => {
        try {
          return await previewFetch(options.previewReadConfig(), props, request, options.contentFetch());
        } catch (error) {
          return error instanceof IdentityError && error.code === 'FORBIDDEN' ? new Response(null, { status: 404 }) : fail(error);
        }
      },
    },
    media: {
      bind: (projectId, source) => IdentityReplies.capture(() => options.bindMedia(projectId, source)),
      fetch: (request, props) => options.serveMedia(request, props),
    },
  }, options.internalSecret);
}

/** Handles `/internal/authorization/*`, `/internal/platform/content/rebuild-manifests`, and `/internal/platform/*`. */
export async function handlePlatformInternalRoutes(
  request: Request,
  options: {
    readonly internalSecret: string | undefined;
    readonly projectAuthorizationSource: () => IProjectAuthorizationBinding;
    readonly previewReadConfig: () => IRootPreviewReadConfig;
    readonly contentFetch: () => typeof fetch;
    readonly internalHttp: () => PlatformInternalHttp;
  },
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (pathname.startsWith(PROJECT_AUTHORIZATION_PREFIX + '/')) {
    const handled = await new ProjectAuthorizationHttp(options.projectAuthorizationSource(), options.internalSecret).handle(request);
    if (handled) return handled;
  }
  if (pathname === PLATFORM_INTERNAL_PREFIX + '/content/rebuild-manifests' && request.method === 'POST') {
    const secret = options.internalSecret;
    if (!secret || request.headers.get(INTERNAL_SECRET_HEADER) !== secret) return new Response(null, { status: 403 });
    const body = await request.json().catch(() => null) as { projectId?: unknown } | null;
    const { database, providers } = options.previewReadConfig();
    const send = options.contentFetch();
    const summary = await rebuildProjectManifests({
      database,
      ...(typeof body?.projectId === 'string' && body.projectId.trim() ? { projectId: body.projectId.trim() } : {}),
      openStore: (project) => {
        const provider = providers(project).find((one) => one.store === 'content');
        return provider ? new StoreCapabilityCore({ provider, mode: 'read-write' }, send) : null;
      },
    });
    return Response.json({ ok: true, ...summary }, { headers: { 'cache-control': 'private, no-store' } });
  }
  if (pathname.startsWith(PLATFORM_INTERNAL_PREFIX + '/')) {
    const handled = await options.internalHttp().handle(request);
    if (handled) return handled;
  }
  return null;
}

export interface IPrivateServiceAdmission {
  readonly publisherProjectId: string;
  readonly admit: NonNullable<IHostConfig['serviceCall']>;
}

const NOBODY: TPeople = new Map();
const PLATFORM_EPOCH_TTL_MS = 10_000;

const plainText = (status: number, body: string) => new Response(body, {
  status,
  headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
});

export async function isPlatformSite(
  config: Pick<IPortablePlatformConfig, 'registry'>,
  hostname: string,
  projectsDomain: string,
): Promise<boolean> {
  const sub = subdomainOf(hostname, projectsDomain);
  return sub !== null && await config.registry.bySubdomain(sub).catch(() => null) !== null;
}

export interface IPlatformServeOptions {
  readonly ctx?: IHostContext;
  readonly service?: IPrivateServiceAdmission;
  readonly contentSource?: IRootSourceAdmission;
  readonly scheme?: 'http' | 'https';
  readonly internalSecret: string | undefined;
  readonly runnerPool: PlatformRunnerPool;
  readonly cache?: () => ReturnType<typeof edgeCache>;
  readonly databaseGrant?: IHostConfig['databaseGrant'];
  readonly clientIp?: IHostConfig['clientIp'];
  readonly platformConfig: (options?: { readonly freshRegistry?: boolean }) => IPortablePlatformConfig;
  readonly identityDiscovery?: (request: Request) => Response | null;
  readonly createIdentity?: (request: Request, config: IProjectConfig) => (IStandaloneHostIdentity & {
    forward(target: Request, send: (forwarded: Request) => Promise<Response>): Promise<Response>;
  }) | null;
  readonly sourcePolicies: () => IRootSourcePolicies | undefined;
  readonly contentSourcePolicy: () => IRootSourcePolicyPort | undefined;
  readonly personalPlatformRuntime: () => ReturnType<typeof personalPlatformRuntimeOf>;
  readonly controlAuthority: () => IRootPlatformAuthorityBinding | undefined;
  readonly previewConfig: () => IRootPreviewConfig;
  readonly previewReadConfig: () => IRootPreviewReadConfig;
  readonly resourceReadConfig: () => IRootResourceRuntimeConfig;
  readonly contentFetch: () => typeof fetch;
  readonly contentFor: (projectId: string, platform: IPortablePlatformConfig, source?: IRootSourceAdmission) => { handle(request: Request): Promise<Response> };
  readonly siteIconFor: (projectId: string, platform: IPortablePlatformConfig, source?: IRootSourceAdmission) => { handle(request: Request): Promise<Response> };
  readonly projectMemoryFor: (projectId: string, platform: IPortablePlatformConfig, source: IRootSourceAdmission) => { fetch(request: Request): Promise<Response> };
  readonly mediaAvailable: (projectId: string) => Promise<boolean>;
  readonly createMediaFetch: (
    projectId: string,
    origin: string,
    identity: IStandaloneHostIdentity | null,
    sessionSecret: string | null,
    contentSource?: IRootSourceAdmission,
  ) => (request: Request) => Promise<Response>;
  readonly createServiceCall: (input: {
    readonly project: IProjectRecord;
    readonly origin: string;
    readonly config: IProjectConfig;
    readonly siteFetch: typeof fetch;
    readonly platform: IPortablePlatformConfig;
    readonly identity: IStandaloneHostIdentity | null;
    readonly ctx?: IHostContext;
  }) => NonNullable<IHostConfig['serviceCall']>;
  readonly bindResourceRead?: (ctx: IHostContext | undefined, projectId: string, originalPass: string) => Promise<{ fetch(request: Request): Promise<Response> }>;
  readonly bindPreview?: (ctx: IHostContext | undefined, projectId: string, selected: string, grant: IPreviewResourceGrant) => Promise<{
    readonly reader: { fetch(request: Request): Promise<Response> };
    readonly isolationKey: string;
  }>;
}

/** Portable shared-platform project handler (used by Cloudflare platformWorker and VPS). */
export async function servePlatformProject(request: Request, options: IPlatformServeOptions): Promise<Response> {
  const discovery = options.service ? null : options.identityDiscovery?.(request);
  if (discovery) return discovery;
  const method = request.method.toUpperCase();
  const pathname = new URL(request.url).pathname;
  const freshRegistry = Boolean(options.service)
    || (method !== 'GET' && method !== 'HEAD')
    || request.headers.has('cookie')
    || request.headers.has('authorization')
    || pathname.startsWith('/__mosetta__/')
    || pathname.startsWith('/api/')
    || pathname === '/workbench'
    || pathname.startsWith('/workbench/');
  let platform: IPortablePlatformConfig;
  try {
    platform = options.platformConfig(freshRegistry ? { freshRegistry: true } : undefined);
  } catch (e) {
    if (e instanceof PlatformConfigError) return plainText(500, `mosetta platform: ${e.message}`);
    throw e;
  }
  const scheme = options.scheme ?? 'https';
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  if (host === platform.projectsDomain) {
    return Response.redirect(platform.cabinetOrigin ? `${platform.cabinetOrigin}/` : 'https://example.com/', 302);
  }
  const subdomain = subdomainOf(host, platform.projectsDomain);
  if (!subdomain) {
    const moved = movedAddress(url, platform.projectsDomain, platform.platformDomain, scheme);
    const known = moved ? await platform.registry.bySubdomain(moved.subdomain) : null;
    if (moved && known?.status === 'active' && known.ready === true) return Response.redirect(moved.location, 301);
    return plainText(404, 'mosetta platform: not a project address');
  }

  const timing = new ServerTiming();
  const registry = platform.registry;
  const project = await timing.measure('project', () => registry.bySubdomain(subdomain));
  if (!project || project.status !== 'active' || project.ready !== true) return plainText(404, `There is no site at ${host}.`);
  if (project.mode !== 'shared') {
    return options.service
      ? plainText(501, 'Private service invocation currently requires a shared project host.')
      : plainText(404, `There is no site at ${host}.`);
  }
  const expectedOrigin = `${scheme}://${project.subdomain}.${platform.projectsDomain}`;
  if (options.service && (project.id !== options.service.publisherProjectId || url.origin !== expectedOrigin)) {
    return plainText(403, 'The service invocation does not name this publisher.');
  }
  const reenter = (inner: Request) => servePlatformProject(inner, {
    ...options,
    service: undefined,
    contentSource: undefined,
  });
  const projectsDomain = platform.projectsDomain;
  const siteFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const asked = new Request(input, init);
    const api = apiOriginOf(platform, scheme);
    if (api && platform.api && new URL(asked.url).origin === api) {
      return platform.api.fetch(withApiInternalSecret(asked, options.internalSecret));
    }
    return await isPlatformSite(platform, new URL(asked.url).hostname, projectsDomain) ? reenter(asked) : fetch(asked);
  };
  const config: IProjectConfig = {
    ...projectConfigFor(platform, project, host, NOBODY, {
      databaseGrant: options.databaseGrant,
      clientIp: options.clientIp,
      scheme,
    }),
    scopeIds: [],
    siteFetch,
  };
  const identity = options.service ? null : (options.createIdentity?.(request, config) ?? null);
  const browser = await identity?.handleBrowser();
  if (browser) return browser;

  const personalRuntime = options.personalPlatformRuntime();
  const sourcePolicies = options.sourcePolicies();
  const contentFetch = options.contentFetch();

  const defaultBindResourceRead = async (ctx: IHostContext | undefined, projectId: string, originalPass: string) => {
    const started = Date.now();
    try {
      const entry = ctx?.exports?.ResourceReadInvocation as ((opts: { props: IResourceReadInvocationProps }) => { fetch(req: Request): Promise<Response> }) | undefined;
      if (typeof entry !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
      return entry({ props: await captureResourceRead(options.resourceReadConfig(), projectId, originalPass) });
    } catch (error) {
      const stack = error instanceof Error ? (error.stack ?? '').slice(0, 8192) : '';
      const cause = stack.includes('CurrentProjectAccess') ? 'CURRENT_ACCESS'
        : stack.includes('SqlIdentitySessions') ? 'IDENTITY_SQL'
          : stack.includes('IdentityCallerProfiles') ? 'PROFILE_WINDOW'
            : stack.includes('FixedCredentialStoreReadAuthority') ? 'READ_AUTHORITY' : 'UNKNOWN';
      console.warn('[mosetta] Resource read rejected', {
        phase: 'RESOURCE_READ_BIND',
        cause,
        code: error instanceof IdentityError ? error.code : 'UNEXPECTED',
        elapsedMs: Date.now() - started,
      });
      throw error;
    }
  };

  const defaultBindPreview = async (ctx: IHostContext | undefined, projectId: string, selected: string, grant: IPreviewResourceGrant) => {
    const entry = ctx?.exports?.PreviewRead as ((opts: { props: IPreviewInvocationProps }) => { fetch(req: Request): Promise<Response> }) | undefined;
    if (typeof entry !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const bound = await openPreview(options.previewReadConfig(), projectId, selected, grant);
    return { reader: entry({ props: bound.props }), isolationKey: bound.isolationKey };
  };

  const bindResourceRead = options.bindResourceRead ?? defaultBindResourceRead;
  const bindPreview = options.bindPreview ?? defaultBindPreview;

  const preview = hostPreviewOf(request, project.id, identity, {
    issue: (id, pass, selected, expires) => IdentityReplies.capture(() => issuePreview(options.previewConfig(), id, pass, selected, expires)),
    open: (id, selected, grant) => IdentityReplies.capture(() => bindPreview(options.ctx, id, selected, grant)),
  }, config.sessionSecret);

  const eventBase: IProjectConfig = {
    ...config,
    preview,
    resourceReadAuthority: { bindStore: (id: string, token: string) => bindResourceRead(options.ctx, id, token) },
    sourcePolicies,
    contentSourcePolicy: {
      bind: (target: IExecutionTarget, slot: TRootSourceSlot) => options.contentSourcePolicy()?.bind(target, slot) ?? Promise.resolve(null),
    },
  };
  const contentCommands = identity
    ? (inner: Request) => identity.forward(inner, (forwarded) => options.contentFor(project.id, platform, options.contentSource).handle(forwarded))
    : null;
  const siteIcon = identity
    ? (inner: Request) => identity.forward(inner, (forwarded) => options.siteIconFor(project.id, platform, options.contentSource).handle(forwarded))
    : null;
  const projectMemoryCommands = identity
    ? (inner: Request) => identity.forward(inner, (forwarded) => {
      if (!options.contentSource) throw new IdentityError('FORBIDDEN');
      return options.projectMemoryFor(project.id, platform, options.contentSource).fetch(forwarded);
    })
    : null;
  const needsMedia = hostMediaPath(url.pathname)
    || url.pathname === PROJECT_PATH
    || url.pathname === PREVIEW_SHARE_PATH
    || url.pathname === PREVIEW_OPEN_PATH;
  const mediaFetch = needsMedia && await options.mediaAvailable(project.id)
    ? options.createMediaFetch(project.id, url.origin, identity, config.sessionSecret, options.contentSource)
    : undefined;

  const clientIp = options.clientIp;
  const eventConfig: IProjectConfig = {
    ...eventBase,
    contentCommands,
    siteIcon,
    projectMemoryCommands,
    mediaFetch,
    ...(identity ? {
      identity,
      execution: hostExecutionOf(identity, eventBase, options.ctx),
      platformExecution: platformAttachmentOf(identity, project.id, options.controlAuthority(), options.ctx, clientIp),
      ...(personalRuntime ? { personalExecution: personalExecutionOf(identity, project.id, personalRuntime.policies(), options.ctx, clientIp) } : {}),
    } : {}),
    serviceCall: options.service
      ? options.service.admit
      : options.createServiceCall({ project, origin: url.origin, config, siteFetch, platform, identity, ctx: options.ctx }),
  };
  useCapabilityFetch(contentFetch);
  const runnerCache = options.cache ?? edgeCache;
  const runner = options.runnerPool.get(
    `${project.id}|${palettesKeyOf(project)}`,
    () => new FactoryGate(config.loader, config.providerOrigin, contentFetch, config.providers, runnerCache(), project.id, PLATFORM_EPOCH_TTL_MS),
  );
  return withServerTiming(await serveProject(request, eventConfig, runner, options.ctx), timing);
}

/** Portable top-level platform fetch handler (internal routes -> IP allow-list / shared preview -> servePlatformProject). */
export async function servePlatformRequest(
  request: Request,
  options: {
    readonly internalSecret: string | undefined;
    readonly allowedIps: string | undefined;
    readonly previewKey: string | undefined;
    readonly clientIp?: (request: Request) => string | undefined;
    readonly projectAuthorizationSource: () => IProjectAuthorizationBinding;
    readonly previewReadConfig: () => IRootPreviewReadConfig;
    readonly contentFetch: () => typeof fetch;
    readonly internalHttp: () => PlatformInternalHttp;
    readonly serveProject: (request: Request) => Promise<Response>;
    readonly onError?: (error: unknown) => Response;
  },
): Promise<Response> {
  const handled = await handlePlatformInternalRoutes(request, options);
  if (handled) return handled;
  const closed = closedTo(request, options.allowedIps, options.clientIp);
  if (closed && !(await opensSharedView(request, options.previewKey))) return closed;
  const fail = options.onError ?? identityFailureResponse;
  try {
    return withBoundedBrowserCaching(await options.serveProject(request));
  } catch (error) {
    return fail(error);
  }
}

/** Portable platform CallerOutbound handler (API routing, platform site check, content source guard). */
export async function handlePlatformCallerOutbound(
  request: Request,
  props: ICallerOutboundProps,
  options: {
    readonly platform: () => IPortablePlatformConfig;
    readonly internalSecret: string | undefined;
    readonly scheme?: 'http' | 'https';
    readonly clientIpHeader?: string;
    readonly serveInner: (forwarded: Request, contentSource?: IRootSourceAdmission) => Promise<Response>;
    readonly onError?: (error: unknown) => Response;
  },
): Promise<Response> {
  const fail = options.onError ?? identityFailureResponse;
  try {
    const forwarded = callerOutboundRequest(request, props, Date.now(), options.clientIpHeader);
    if (forwarded instanceof Response) return forwarded;
    const platform = options.platform();
    const api = apiOriginOf(platform, options.scheme ?? 'https');
    if (api && platform.api && new URL(forwarded.url).origin === api) {
      return await platform.api.fetch(withApiInternalSecret(forwarded, options.internalSecret));
    }
    if (!await isPlatformSite(platform, new URL(forwarded.url).hostname, platform.projectsDomain)) {
      return await fetch(forwarded);
    }
    const pathname = new URL(forwarded.url).pathname;
    if (([CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH, SITE_ICON_COMMAND_PATH].includes(pathname) || hostMediaPath(pathname)) && !props.content) {
      throw new IdentityError('FORBIDDEN');
    }
    return await options.serveInner(forwarded, props.content);
  } catch (error) {
    return fail(error);
  }
}

/** Portable ResourceReadInvocation handler with safe label-only rejection telemetry. */
export async function handlePlatformResourceReadInvocation(
  request: Request,
  props: IResourceReadInvocationProps,
  options: {
    readonly resourceReadConfig: () => IRootResourceRuntimeConfig;
    readonly contentFetch: () => typeof fetch;
    readonly onError?: (error: unknown) => Response;
  },
): Promise<Response> {
  const started = Date.now();
  const fail = options.onError ?? identityFailureResponse;
  try {
    return await resourceReadFetch(options.resourceReadConfig(), props, request, options.contentFetch());
  } catch (error) {
    const stack = error instanceof Error ? (error.stack ?? '').slice(0, 8192) : '';
    const phase = stack.includes('PublicAccessKeysCache') ? 'PUBLIC_KEYS'
      : stack.includes('FixedCredentialStoreReadAuthority.checkpoint') ? 'READ_WINDOW'
        : stack.includes('SqlIdentitySessions') ? 'IDENTITY_SQL'
          : stack.includes('SqlProjectResourceCatalogues') ? 'PROJECT_CATALOGUE'
            : stack.includes('CurrentProjectAccess') ? 'CURRENT_ACCESS'
              : stack.includes('FixedCredentialStoreReadAuthority') ? 'READ_AUTHORITY'
                : error instanceof RegistrySchemaNotReady ? 'PRIMARY_SCHEMA' : 'UNKNOWN';
    console.warn('[mosetta] Resource read rejected', {
      phase,
      code: error instanceof IdentityError ? error.code : 'UNEXPECTED',
      elapsedMs: Date.now() - started,
    });
    return fail(error);
  }
}

/** Portable PreviewRead handler mapping FORBIDDEN to 404. */
export async function handlePlatformPreviewRead(
  request: Request,
  props: IPreviewInvocationProps,
  options: {
    readonly previewReadConfig: () => IRootPreviewReadConfig;
    readonly contentFetch: () => typeof fetch;
    readonly onError?: (error: unknown) => Response;
  },
): Promise<Response> {
  const fail = options.onError ?? identityFailureResponse;
  try {
    return await previewFetch(options.previewReadConfig(), props, request, options.contentFetch());
  } catch (error) {
    return error instanceof IdentityError && error.code === 'FORBIDDEN' ? new Response(null, { status: 404 }) : fail(error);
  }
}
