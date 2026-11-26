import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import { ProjectAccess } from '@mosetta/server-action/access';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import { IDENTITY_HEADER } from '@mosetta/server-action/core';
import { CodeIoSession, databaseOf } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { FactoryGate } from '@mosetta/server/factoryGate';
import { grantThrough } from '@mosetta/server/storeCapability';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { ConnectorHandle } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlRegistry, SqlResourceReconciler, SqlRootSourcePolicies } from '@mosetta/tenancy';
import type { IMembership, IProjectRecord, IProjectRegistry, ISqlDatabase, IUserRef } from '@mosetta/tenancy';
import {
  browserBindingPhotographer,
  cloudflareBrowserPhotographer,
  httpBrowserPhotographer,
} from '@mosetta/web-scout';
import type { IBrowserBinding, IPagePhotographer } from '@mosetta/web-scout';
import { apiCodeIoPort, apiEnsurePalette } from '../authorities/apiCodeIo';
import type { IApiCodeIoConfig } from '../authorities/apiCodeIo';
import { OriginSourcePolicies, RootSourcePolicies } from '../authorities/sourcePolicy';
import type { IRootSourceDeployment } from '../authorities/sourcePolicy';
import { closedTo } from '../host/addressGate';
import { PREVIEW_SHARE_PATH } from '../host/gateKeeper';
import { ProjectConfigError } from '../host/hostConfigTypes';
import { INTERNAL_SECRET_HEADER, InternalSecretGuard, stripInternalHeaders } from '../internal/internalAuth';
import type { IHttpFetcher } from '../internal/internalAuth';
import { createStoreForgeCache } from '../palettes/forgeProxy';
import type { IForgeArtifactCache } from '../palettes/forgeProxy';
import { frameworkVersionsOf, paletteTemplate } from '../palettes/paletteRelease';
import { projectPermissions, ProjectPermissionCatalogues } from '../permissions/projectPermissions';
import { apiCallerJson, apiIdentityFailure } from '../platform/apiAccess';
import type { IApiIdentity } from '../platform/apiAccess';
import {
  ApiConfigError,
  ApiModules,
  apiPaletteProject,
  codePublishPhase,
  paletteTarget,
  parsePaletteTemplate,
  parsePublishTargets,
  serveApi,
} from '../platform/apiHost';
import type { IApiHost, IPublishTarget } from '../platform/apiHost';
import { runBuildRequest } from '../platform/buildCoordinator';
import type { IBuildCoordinator } from '../platform/buildCoordinator';
import type { IProjectConfig } from '../platform/project';
import { mayThere } from '../platform/provisioning';
import { applyRegistrySchema } from '../platform/registryDatabase';
import { projectAddressListOf } from './hostWiring';
import type { IPortableProjectEnv } from './projectWiring';

export const DEFAULT_API_NPM_REGISTRY = 'https://registry.npmjs.org';

/** Service binding / plain HTTP fetcher for inter-service calls. */
export type IServiceBinding = IHttpFetcher;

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
  readonly BUILDER_VERSION?: string;
  readonly NPM_REGISTRY?: string;
  readonly OPERATOR_PERMISSION?: string;
}

/** Portable sites reach config used by API & MCP tools. */
export interface IPortableSitesConfig {
  readonly projectsDomain: string;
  readonly platformCode: string;
  readonly registry: IProjectRegistry;
  readonly platform: IServiceBinding | null;
  readonly browser: IPagePhotographer | IBrowserBinding | null;
}

/** Resolves a provider-neutral screenshot photographer for API MCP tools from portable env settings. */
export function apiPhotographerOf(env: IPortableApiEnv, fetchImpl?: typeof fetch): IPagePhotographer | null {
  const endpoint = env.SCREENSHOT_SERVICE_URL?.trim();
  if (endpoint) {
    const token = env.SCREENSHOT_SERVICE_TOKEN?.trim() || undefined;
    return httpBrowserPhotographer({
      endpoint,
      ...(token ? { token } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }
  const cfToken = env.CLOUDFLARE_API_TOKEN?.trim();
  const cfAccountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (cfToken && cfAccountId) {
    return cloudflareBrowserPhotographer({
      accountId: cfAccountId,
      token: cfToken,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }
  if (env.BROWSER) return browserBindingPhotographer(env.BROWSER);
  return null;
}

/** Portable builder port used by API builds (Cloudflare Builder DO or HttpBuildCoordinator). */
export interface IPortableApiBuilder {
  readonly version: string;
  coordinator(name: string, version: string): IBuildCoordinator;
}

export interface IPortableApiConfig {
  readonly project: IProjectConfig;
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

export const apiInternalSecretOf = (env: Pick<IPortableApiEnv, 'IDENTITY_INTERNAL_SECRET'>): string | undefined => env.IDENTITY_INTERNAL_SECRET;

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
    return { issuer: null };
  }
}

/** Computes event-local authorization providers for an API project + palette release target. */
export function apiAuthorizationProvidersOf(
  projectProviders: readonly IStoreConnector[],
  publishTargetsRaw: string | undefined,
  platformCodeRaw: string | undefined,
  record: IProjectRecord,
): readonly IStoreConnector[] {
  const targets = parsePublishTargets(publishTargetsRaw);
  const template = parsePaletteTemplate(publishTargetsRaw);
  const primary = targets.get('platform')?.providers ?? projectProviders;
  const sources: IStoreConnector[] = primary.map((provider) => ({ ...provider, source: 'host' }));
  const base = (platformCodeRaw ?? '').trim();
  if (base) sources.unshift({ name: 'platform', source: 'host', store: 'public-code', intent: 'read', connector: { transport: 'web', url: base } });
  for (const brand of record.palettes ?? []) {
    for (const provider of template ? paletteTarget(template, brand).providers : []) {
      sources.push({ ...provider, source: brand });
    }
  }
  return sources;
}

export interface IApiPorts {
  readonly project: IProjectConfig;
  readonly registryDb: ISqlDatabase | null;
  readonly builder?: IPortableApiBuilder | null;
  readonly defaultNpmRegistry?: string;
  readonly allowHttpLocalIssuer?: boolean;
}

/** Assembles a portable API config from env + Layer 1 ports. */
export function portableApiConfigOf(env: IPortableApiEnv, ports: IApiPorts): IPortableApiConfig {
  const project = {
    ...ports.project,
    providers: ports.project.providers.map((provider) => ['public-code', 'private-code'].includes(provider.store)
      ? { ...provider, intent: 'read' as const }
      : provider),
  };
  const projectRegistry = ports.registryDb ? new SqlRegistry(ports.registryDb) : null;
  if (!project.providers.length) throw new ProjectConfigError('PROVIDERS (the API\'s own stores) is not set');
  const template = parsePaletteTemplate(env.PUBLISH_TARGETS);
  const targets = parsePublishTargets(env.PUBLISH_TARGETS);
  const permissions = (record: IProjectRecord) => projectPermissions.read(
    apiAuthorizationProvidersOf(ports.project.providers, env.PUBLISH_TARGETS, env.PLATFORM_CODE, record),
    record.disabledDistributions,
  );
  const projectsDomain = (env.PROJECTS_DOMAIN ?? '').trim().toLowerCase();
  const platformCode = (env.PLATFORM_CODE ?? '').trim();
  const sites: IPortableSitesConfig | null = projectsDomain && platformCode && projectRegistry
    ? { projectsDomain, platformCode, registry: projectRegistry, platform: env.PLATFORM ?? null, browser: apiPhotographerOf(env) }
    : null;
  return {
    project,
    targets,
    projectRegistry,
    cabinetProjectId: (env.CABINET_PROJECT ?? '').trim() || null,
    operatorPermission: (env.OPERATOR_PERMISSION ?? '').trim() || null,
    identityIssuer: apiIdentitySettingsOf(env, { allowHttpLocal: ports.allowHttpLocalIssuer }).issuer,
    palettes: template && projectRegistry ? { template, registry: projectRegistry, permissions } : null,
    namespace: (env.API_NAMESPACE ?? '').trim() || 'mosetta-api',
    sites,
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
  return {
    projectsDomain: env.PROJECTS_DOMAIN,
    cabinetProjectId,
    operatorPermission,
    open,
  };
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
      modulePattern: new RegExp(`^_ns_${escapedNs}_t_server_n_code_v_[0-9_]+$`),
    }])
    : compiled
      ? new RootSourcePolicies(() => new SqlRootSourcePolicies(database), compiled)
      : { bind: () => Promise.resolve(null), check: () => Promise.reject(new IdentityError('FORBIDDEN')) };
  return {
    captures: new Map(),
    database,
    verifier,
    ttlMs,
    providers: (project) => apiAuthorizationProvidersOf(rawProjectProviders, env.PUBLISH_TARGETS, env.PLATFORM_CODE, project),
    permissions: new ProjectPermissionCatalogues(fetch, Date.now, ttlMs),
    cabinetProjectId: configured.cabinetProjectId,
    operatorPermission: configured.operatorPermission,
    sources,
    target: (project, name) => {
      if (project.status !== 'active' || project.ready !== true) return null;
      const target = name.startsWith('palettes/') && configured.palettes
        ? paletteTarget(configured.palettes.template, name.slice(9), project.namespace)
        : project.id === configured.cabinetProjectId ? configured.targets.get(name) : null;
      if (!target || target.name !== name) return null;
      const pub = target.providers.find((one) => one.store === 'public-code');
      const priv = target.providers.find((one) => one.store === 'private-code');
      return pub && priv ? { public: pub, private: priv } : null;
    },
  };
}

export interface IPortableApiReady {
  readonly config: IProjectConfig;
  readonly codeIo: () => IApiCodeIoConfig;
  readonly runner: FactoryGate;
  readonly targets: ReadonlyMap<string, IPublishTarget>;
  readonly projectRegistry: IPortableApiConfig['projectRegistry'];
  readonly cabinetProjectId: string | null;
  readonly operatorPermission: string | null;
  readonly palettes: IPortableApiConfig['palettes'];
  readonly modules: ApiModules;
  readonly sites: IPortableSitesConfig | null;
  readonly editorContent: (() => Promise<string | null>) | null;
  readonly builder: IPortableApiBuilder | null;
  readonly registry: string;
}

const API_EPOCH_TTL_MS = 10_000;
const LOOK_HOURS = 24 * 7;

/** Creates the ready API runtime handle (FactoryGate + lazy CodeIo + ApiModules). */
export function createApiReady(
  configured: IPortableApiConfig,
  codeIoFactory: () => IApiCodeIoConfig,
  editorContentFactory?: (platformCode: string) => () => Promise<string | null>,
): IPortableApiReady {
  const runner = new FactoryGate(
    configured.project.loader,
    configured.project.providerOrigin,
    undefined,
    configured.project.providers,
    null,
    '',
    API_EPOCH_TTL_MS,
    [],
  );
  let codeIo: IApiCodeIoConfig | null = null;
  return {
    config: configured.project,
    codeIo: () => codeIo ??= codeIoFactory(),
    runner,
    targets: configured.targets,
    projectRegistry: configured.projectRegistry,
    cabinetProjectId: configured.cabinetProjectId,
    operatorPermission: configured.operatorPermission,
    palettes: configured.palettes,
    modules: new ApiModules(configured.project.providers, configured.namespace),
    sites: configured.sites,
    editorContent: configured.sites && editorContentFactory ? editorContentFactory(configured.sites.platformCode) : null,
    builder: configured.builder,
    registry: configured.registry,
  };
}

type TTargetedSiteIdentity = IApiIdentity & {
  hasSiteAccess?: (registry: IPortableSitesConfig['registry'], user: { readonly id: string }, subdomain: string) => Promise<boolean>;
};

async function checkSiteAccess(
  identity: IApiIdentity,
  registry: IPortableSitesConfig['registry'],
  person: { readonly id: string },
  subdomain: string,
  projectsDomain: string,
  hostname: string,
): Promise<boolean> {
  const targeted = identity as TTargetedSiteIdentity;
  if (typeof targeted.hasSiteAccess === 'function') {
    return targeted.hasSiteAccess(registry, person, subdomain);
  }
  const allowed = await identity.sites(registry, person);
  return allowed.some(({ project }) => hostname === `${project.subdomain}.${projectsDomain}`);
}

export interface IPortableSiteReach {
  readonly projectsDomain: string;
  sitesOf(user: IUserRef): Promise<readonly IMembership[]>;
  fetch(request: Request): Promise<Response>;
  contentModule(): Promise<string | null>;
  readonly browser?: IPagePhotographer | IBrowserBinding | null;
}

export interface IPortableCodeReach {
  readonly projectsDomain: string;
  sitesOf(user: IUserRef): Promise<readonly IMembership[]>;
  api(request: Request): Promise<Response>;
  site(request: Request): Promise<Response>;
  readonly registry: string;
  readonly fetch?: typeof fetch;
}

/** Portable siteReach factory forwarding client address and enforcing per-request site authorization. */
export function createApiSiteReach(
  sites: IPortableSitesConfig,
  editorContent: () => Promise<string | null>,
  request: Request,
  identity: IApiIdentity,
  options?: {
    readonly clientIp?: (request: Request) => string | undefined;
    readonly clientIpHeader?: string;
    readonly scheme?: 'http' | 'https';
  },
): IPortableSiteReach {
  const clientIpHeader = options?.clientIpHeader ?? 'cf-connecting-ip';
  const address = options?.clientIp ? options.clientIp(request) : (request.headers.get('cf-connecting-ip') ?? undefined);
  const scheme = options?.scheme ?? 'https';
  const expectedProtocol = `${scheme}:`;
  const suffix = `.${sites.projectsDomain}`;
  const allowedSubdomains = new Map<string, Promise<boolean>>();
  return {
    projectsDomain: sites.projectsDomain,
    sitesOf: async (user) => {
      const started = Date.now();
      try {
        return await identity.sites(sites.registry, user);
      } catch (error) {
        const stack = error instanceof Error ? (error.stack ?? '').slice(0, 8192) : '';
        const cause = stack.includes('IdentityCallerProfiles') ? 'PROFILE_WINDOW'
          : stack.includes('PublicAccessKeysCache') ? 'PUBLIC_KEYS' : 'UNKNOWN';
        console.warn('[mosetta] Site reach rejected', {
          phase: 'SITE_LIST',
          cause,
          code: error instanceof IdentityError ? error.code : 'UNEXPECTED',
          elapsedMs: Date.now() - started,
        });
        throw error;
      }
    },
    contentModule: editorContent,
    browser: sites.browser,
    fetch: async (outward) => {
      const url = new URL(outward.url);
      const started = Date.now();
      let phase = 'SITE_PERSON';
      try {
        const person = await identity.person();
        phase = 'SITE_MEMBERSHIPS';
        const subdomain = url.protocol === expectedProtocol && !url.port && url.hostname.endsWith(suffix)
          ? url.hostname.slice(0, -suffix.length)
          : '';
        if (!subdomain || subdomain.includes('.')) throw new IdentityError('FORBIDDEN');
        const cacheKey = `${person.id}:${subdomain}`;
        let check = allowedSubdomains.get(cacheKey);
        if (!check) {
          check = checkSiteAccess(identity, sites.registry, person, subdomain, sites.projectsDomain, url.hostname);
          allowedSubdomains.set(cacheKey, check);
          check.catch(() => {
            if (allowedSubdomains.get(cacheKey) === check) allowedSubdomains.delete(cacheKey);
          });
        }
        if (!await check) throw new IdentityError('FORBIDDEN');
        if (address) outward.headers.set(clientIpHeader, address);
        phase = 'SITE_FORWARD';
        const response = await identity.forward(outward, (forwarded) => sites.platform ? sites.platform.fetch(forwarded) : fetch(forwarded));
        if ([401, 403, 503].includes(response.status)) {
          await response.body?.cancel();
          throw new IdentityError(response.status === 401 ? 'INVALID_PASS' : response.status === 403 ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE');
        }
        return response;
      } catch (error) {
        const stack = error instanceof Error ? (error.stack ?? '').slice(0, 8192) : '';
        const cause = stack.includes('IdentityCallerProfiles') ? 'PROFILE_WINDOW'
          : stack.includes('PublicAccessKeysCache') ? 'PUBLIC_KEYS' : 'UNKNOWN';
        console.warn('[mosetta] Site reach rejected', {
          phase,
          cause,
          code: error instanceof IdentityError ? error.code : 'UNEXPECTED',
          elapsedMs: Date.now() - started,
        });
        throw error;
      }
    },
  };
}

async function paletteTargetOf(palettes: NonNullable<IPortableApiReady['palettes']>, brand: string, projectHint?: string): Promise<IPublishTarget | null> {
  const project = await apiPaletteProject(palettes.registry, brand, projectHint);
  return project ? paletteTarget(palettes.template, brand, project.namespace) : null;
}

async function releasedIn(target: IPublishTarget): Promise<string[]> {
  const store = target.providers.find((p) => p.store === 'public-code');
  if (!store) return [];
  const res = await new ConnectorHandle(store).get('modules.json');
  if (!res.ok) {
    await res.body?.cancel();
    return [];
  }
  const catalog: unknown = await res.json();
  return Array.isArray(catalog) ? catalog.map((entry: { id?: unknown }) => entry?.id).filter((id): id is string => typeof id === 'string') : [];
}

async function platformReleased(platformCode: string): Promise<string[]> {
  const res = await fetch(`${platformCode.endsWith('/') ? platformCode : `${platformCode}/`}modules.json`);
  if (!res.ok) {
    await res.body?.cancel();
    return [];
  }
  const catalog: unknown = await res.json();
  return Array.isArray(catalog) ? catalog.map((entry: { id?: unknown }) => entry?.id).filter((id): id is string => typeof id === 'string') : [];
}

async function releasedFor(target: IPublishTarget, sites: IPortableSitesConfig | null): Promise<string[]> {
  const own = await releasedIn(target);
  return target.palette && sites ? [...own, ...await platformReleased(sites.platformCode)] : own;
}

async function templateFor(platformCode: string, brand: string): Promise<Record<string, string> | null> {
  const versions = frameworkVersionsOf(await platformReleased(platformCode));
  return versions ? paletteTemplate(brand, versions) : null;
}

async function lookLinkOf(
  palettes: NonNullable<IPortableApiReady['palettes']>,
  sites: IPortableSitesConfig,
  brand: string,
  override: string,
  request: Request,
  identity: IApiIdentity,
  options?: {
    readonly clientIp?: (request: Request) => string | undefined;
    readonly clientIpHeader?: string;
    readonly scheme?: 'http' | 'https';
  },
  projectHint?: string,
): Promise<string | null> {
  const project = await apiPaletteProject(palettes.registry, brand, projectHint);
  if (!project) return null;
  const scheme = options?.scheme ?? 'https';
  const share = new Request(`${scheme}://${project.subdomain}.${sites.projectsDomain}${PREVIEW_SHARE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ previewOverride: override, path: '/', hours: LOOK_HOURS }),
  });
  const clientIpHeader = options?.clientIpHeader ?? 'cf-connecting-ip';
  const address = options?.clientIp ? options.clientIp(request) : (request.headers.get('cf-connecting-ip') ?? undefined);
  if (address) share.headers.set(clientIpHeader, address);
  const res = await identity.forward(share, (forwarded) => sites.platform ? sites.platform.fetch(forwarded) : fetch(forwarded));
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const { url } = await res.json() as { url?: unknown };
  return typeof url === 'string' ? url : null;
}

const forgeCaches = new Map<string, IForgeArtifactCache>();

function forgeCacheOf(targets: ReadonlyMap<string, IPublishTarget>): IForgeArtifactCache | undefined {
  const store = targets.get('platform')?.providers.find((p) => p.store === 'private-code');
  if (!store || store.connector.transport !== 's3') return undefined;
  const cacheKey = `${store.connector.endpoint}|${store.connector.bucket}|${store.connector.prefix ?? ''}`;
  let cached = forgeCaches.get(cacheKey);
  if (!cached) {
    const handle = new ConnectorHandle(store);
    cached = createStoreForgeCache({
      get: (key) => handle.get(key),
      put: (key, body, opts) => handle.put(key, body instanceof Uint8Array ? body : new Uint8Array(body), opts),
    }, { prefix: 'forge-cache/' });
    forgeCaches.set(cacheKey, cached);
  }
  return cached;
}

/** Assembles the portable IApiHost facade for serveApi(). */
export function createApiHost(
  ready: IPortableApiReady,
  ctx: IHostContext | undefined,
  identity: IApiIdentity,
  options?: {
    readonly clientIp?: (request: Request) => string | undefined;
    readonly clientIpHeader?: string;
    readonly scheme?: 'http' | 'https';
  },
): IApiHost {
  const forgeCache = forgeCacheOf(ready.targets);
  return {
    identity,
    registry: ready.projectRegistry,
    captureTarget: async (target, permission) => {
      await apiCodeIoPort(ready.codeIo(), identity, target, permission === 'code.release' ? 'release.plan' : 'sources.read', '0'.repeat(64));
    },
    cabinetProjectId: ready.cabinetProjectId,
    operatorPermission: ready.operatorPermission,
    targets: ready.targets,
    fullIdOf: (module) => ready.modules.fullIdOf(module),
    run: async (inward, code) => {
      const expectedCode = code ? await ready.modules.fullIdOf('code') : null;
      return ready.runner.fetch(inward, undefined, grantThrough(ctx), undefined, undefined, [], undefined, undefined, async (request, routed) => {
        if (!code || !expectedCode || routed.moduleId !== expectedCode) throw new IdentityError('FORBIDDEN');
        const admission = await codePublishPhase('ADMIT_SOURCE', () => ready.codeIo().sources.bind(routed, 'platform'));
        if (!admission) throw new IdentityError('FORBIDDEN');
        const bytes = await request.clone().arrayBuffer();
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((one) => one.toString(16).padStart(2, '0')).join('');
        const operation = code.action === 'push' ? 'release.push' : code.action === 'plan' ? 'release.plan' : code.action === 'draft' ? 'draft.add' : 'draft.list';
        const { port, caller } = await codePublishPhase('BIND_CODE_IO', () => apiCodeIoPort(ready.codeIo(), identity, code.target, operation, digest, ctx, admission));
        const headers = new Headers(request.headers);
        headers.set(IDENTITY_HEADER, apiCallerJson(caller));
        return { request: ProjectAccess.withContext(new Request(request, { headers }), { projectId: caller.current.projectId, scopeIds: caller.current.scopeIds }), code: port };
      });
    },
    paletteTarget: ready.palettes ? (brand, project) => paletteTargetOf(ready.palettes!, brand, project) : null,
    ensurePalette: ready.palettes ? (brand, permission, ensureOpts) => apiEnsurePalette(ready.codeIo(), identity, brand, permission, ensureOpts) : null,
    sourcesOf: async (target, operation) => {
      const { port } = await apiCodeIoPort(ready.codeIo(), identity, target, operation, '0'.repeat(64));
      const session = new CodeIoSession(port);
      return Object.assign(session.private, { finish: () => session.finish(), abandon: () => session.abandon() });
    },
    templateOf: ready.sites ? (brand) => templateFor(ready.sites!.platformCode, brand) : null,
    build: ready.builder ? async (name, build, permission, projectHint) => {
      const target = name.startsWith('palettes/') && ready.palettes ? await paletteTargetOf(ready.palettes, name.slice(9), projectHint) : ready.targets.get(name);
      if (!target) throw new IdentityError('FORBIDDEN');
      const { port } = await apiCodeIoPort(ready.codeIo(), identity, target, permission === 'code.release' ? 'builder.release' : 'builder.edit', '0'.repeat(64));
      return runBuildRequest(ready.builder!.coordinator(name, ready.builder!.version), ready.builder!.version, build, port);
    } : null,
    releasedOf: (target) => releasedFor(target, ready.sites),
    lookLink: ready.palettes && ready.sites
      ? (brand, override, request, projectHint) => lookLinkOf(ready.palettes!, ready.sites!, brand, override, request, identity, options, projectHint)
      : null,
    ...(forgeCache ? { forge: { cache: forgeCache } } : {}),
  };
}

/** Creates the portable ICodeReach facade bridging MCP code tools to serveApi() and siteReach. */
export function createApiCodeReach(
  ready: IPortableApiReady,
  sites: IPortableSitesConfig,
  site: IPortableSiteReach,
  ctx: IHostContext | undefined,
  identity: IApiIdentity,
  apiOrigin: string,
  options?: {
    readonly clientIp?: (request: Request) => string | undefined;
    readonly clientIpHeader?: string;
    readonly scheme?: 'http' | 'https';
  },
): IPortableCodeReach {
  const host = createApiHost(ready, ctx, identity, options);
  return {
    projectsDomain: sites.projectsDomain,
    sitesOf: (user) => identity.sites(sites.registry, user),
    api: async (request) => {
      const actual = new Request(new URL(new URL(request.url).pathname + new URL(request.url).search, apiOrigin), request);
      const result = await identity.forward(actual, (forwarded) => serveApi(forwarded, host));
      if ([401, 403, 503].includes(result.status)) {
        await result.body?.cancel();
        throw new IdentityError(result.status === 401 ? 'INVALID_PASS' : result.status === 403 ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE');
      }
      return result;
    },
    site: (request) => site.fetch(request),
    registry: ready.registry,
  };
}

/** Handles `/v1/operator/migrate` and `/v1/operator/reconcile` operator endpoints. */
export async function handleApiOperatorRoute(
  request: Request,
  options: {
    readonly target: () => IApiMigrationTarget | null;
    readonly createIdentity: (request: Request, projectsDomain?: string) => IApiIdentity;
    readonly internalSecret: string | undefined;
    readonly platformBinding: () => IServiceBinding | null;
    readonly platformInternalOrigin?: string;
  },
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (
    !(pathname === '/v1/operator/migrate' && (request.method === 'POST' || request.method === 'GET'))
    && !(pathname === '/v1/operator/reconcile' && request.method === 'POST')
  ) {
    return null;
  }
  const target = options.target();
  if (!target) {
    return Response.json({ ok: false, error: { code: 'INVALID_CONFIG', message: 'Primary registry migration is not configured' } }, { status: 503 });
  }
  const identity = options.createIdentity(request, target.projectsDomain);
  const person = await identity.person();
  const stub = target.open();
  const rawDb = databaseOf(stub);
  const rawRegistry = new SqlRegistry(rawDb);
  const allowed = await mayThere(rawRegistry, target.cabinetProjectId, person, target.operatorPermission, [{ name: target.operatorPermission, target: 'project' }]);
  if (!allowed) throw new IdentityError('FORBIDDEN');
  if (pathname === '/v1/operator/reconcile') {
    const body = await request.clone().json().catch(() => null) as { projectId?: unknown } | null;
    const input = {
      ...(typeof body?.projectId === 'string' && body.projectId.trim() ? { projectId: body.projectId.trim() } : {}),
    };
    const abandonedCreations = await new SqlResourceReconciler(rawDb).abandonStaleCreations(input);
    return Response.json({ ok: true, abandonedCreations }, { headers: { 'cache-control': 'private, no-store' } });
  }
  if (request.method === 'GET') {
    const [ioOps, ioCats, creations, tech, origin] = await Promise.all([
      rawDb.prepare('SELECT operation_id, project_id, target_name, state FROM project_io_operations WHERE state <> \'completed\' LIMIT 20').all(),
      rawDb.prepare('SELECT operation_id, brand, state FROM project_io_catalogues WHERE state <> \'completed\' LIMIT 20').all(),
      rawDb.prepare('SELECT id, project_id, template_project_id, state, json_extract(project_json, \'$.subdomain\') AS subdomain FROM project_creations WHERE state <> \'completed\' LIMIT 20').all(),
      rawDb.prepare('SELECT proof_digest, consumer_project_id, publisher_project_id, state FROM service_technical_attempts WHERE state <> \'completed\' LIMIT 20').all(),
      rawDb.prepare('SELECT deployment_id, revision, enabled FROM root_source_deployments WHERE deployment_id = \'origin-policy-v1\'').first(),
    ]);
    return Response.json({ ok: true, ioOps: ioOps.results, ioCats: ioCats.results, creations: creations.results, tech: tech.results, origin }, { headers: { 'cache-control': 'private, no-store' } });
  }
  const applied = await applyRegistrySchema(stub);
  if (new URL(request.url).searchParams.get('rebuildManifests') === '1') {
    const secret = options.internalSecret;
    let platformBinding: IServiceBinding | null = null;
    try {
      platformBinding = options.platformBinding();
    } catch {
      platformBinding = null;
    }
    if (!platformBinding || !secret) {
      return Response.json({ ok: false, applied, error: { code: 'INVALID_CONFIG', message: 'Platform binding is not configured' } }, { status: 503 });
    }
    const body = await request.clone().json().catch(() => null) as { projectId?: unknown } | null;
    const base = (options.platformInternalOrigin ?? 'https://platform.internal').replace(/\/+$/, '');
    const delegated = await platformBinding.fetch(new Request(`${base}/internal/platform/content/rebuild-manifests`, {
      method: 'POST',
      headers: { [INTERNAL_SECRET_HEADER]: secret, 'content-type': 'application/json' },
      body: JSON.stringify(typeof body?.projectId === 'string' && body.projectId.trim() ? { projectId: body.projectId.trim() } : {}),
    }));
    const manifests = await delegated.json().catch(() => ({ ok: false, status: delegated.status })) as unknown;
    return Response.json({ ok: delegated.ok, applied, manifests }, { status: delegated.ok ? 200 : 502, headers: { 'cache-control': 'private, no-store' } });
  }
  return Response.json({ ok: true, applied }, { headers: { 'cache-control': 'private, no-store' } });
}

export interface IApiGatewayOptions {
  readonly env: IPortableApiEnv;
  readonly ctx?: IHostContext;
  readonly clientIp?: (request: Request) => string | undefined;
  readonly clientIpHeader?: string;
  readonly scheme?: 'http' | 'https';
  readonly identityDiscovery: (request: Request) => Response | null;
  readonly migrationTarget: () => IApiMigrationTarget | null;
  readonly createIdentity: (request: Request, projectsDomain?: string) => IApiIdentity;
  readonly readyOf: () => IPortableApiReady;
  readonly mcpPath?: string;
  readonly serveMcp?: (request: Request, ready: IPortableApiReady, identity: IApiIdentity, ctx?: IHostContext) => Promise<Response>;
}

/** Portable top-level API gateway handler (internal secret bypass, IP allow-list, discovery, operator routes, MCP, serveApi). */
export async function serveApiGateway(request: Request, options: IApiGatewayOptions): Promise<Response> {
  const internal = new InternalSecretGuard(apiInternalSecretOf(options.env)).matches(request);
  const clean = stripInternalHeaders(request);
  if (!internal) {
    const closed = closedTo(clean, projectAddressListOf(options.env), options.clientIp);
    if (closed) return closed;
  }
  try {
    const discovery = options.identityDiscovery(clean);
    if (discovery) return discovery;
    const operator = await handleApiOperatorRoute(clean, {
      target: options.migrationTarget,
      createIdentity: options.createIdentity,
      internalSecret: apiInternalSecretOf(options.env),
      platformBinding: () => options.readyOf().sites?.platform ?? null,
      platformInternalOrigin: options.env.PLATFORM_ORIGIN?.trim() || 'https://platform.internal',
    });
    if (operator) return operator;
    let ready: IPortableApiReady;
    try {
      ready = options.readyOf();
    } catch (e) {
      if (e instanceof ProjectConfigError || e instanceof ApiConfigError) return new Response(`mosetta API: ${e.message}`, { status: 500 });
      throw e;
    }
    const identity = options.createIdentity(clean, ready.sites?.projectsDomain);
    const mcpPath = options.mcpPath ?? '/mcp';
    if (new URL(clean.url).pathname === mcpPath && options.serveMcp) {
      return await options.serveMcp(clean, ready, identity, options.ctx);
    }
    return await serveApi(clean, createApiHost(ready, options.ctx, identity, {
      clientIp: options.clientIp,
      clientIpHeader: options.clientIpHeader,
      scheme: options.scheme,
    }));
  } catch (error) {
    const failed = apiIdentityFailure(error, clean);
    if (failed) return failed;
    throw error;
  }
}
