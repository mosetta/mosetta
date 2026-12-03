import type { ITranslator } from '@mosetta/content/i18n';
import { Errors } from '@mosetta/core';
import { isValidPackageName } from '@mosetta/core/naming';
import type { IGithubApp } from '@mosetta/github';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import type { IWorkerLoader } from '@mosetta/server/types';
import { CachedRegistry, SqlGithubInstallations, SqlRegistry } from '@mosetta/tenancy';
import type {
  IGithubInstallations,
  IProjectRecord,
  IProjectRegistry,
  IProjectTemplateEntry,
  ISqlDatabase,
} from '@mosetta/tenancy';
import type { IRootSourceDeployment } from '../authorities/sourcePolicy';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import { HostPlatformError } from '../errors';
import { DEFAULT_EDIT_PAGES } from '../host/hostConfigTypes';
import type { IDefaultService, IHostTelemetry, IRateLimiter } from '../host/hostConfigTypes';
import { hostTelemetryOf } from '../host/hostTelemetry';
import type { ITelemetryEnv } from '../host/hostTelemetry';
import type { IHttpFetcher } from '../internal/internalAuth';
import type { ISitePortabilityHere } from '../platform/sitePortabilityHttp';
import { identityAccountUrlOf } from './hostWiring';

/** Raised when shared-platform configuration is missing or malformed. */
export class PlatformConfigError extends HostPlatformError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'PLATFORM_CONFIG_ERROR',
      message,
      status: 500,
      exposure: 'internal',
      parentError,
    });
  }
}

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
  /** Optional portable site archive export/import factory per project. */
  readonly sitePortabilityFor?: (project: IProjectRecord) => ISitePortabilityHere | null;
}

export interface IPlatformPorts {
  readonly registryDb: ISqlDatabase | null;
  readonly translator?: ITranslator | null;
  readonly publicActions?: IRateLimiter | null;
  readonly secrets?: ProjectSecrets | null;
  /** Optional cache key object (e.g. DB binding) for short-TTL public project record caching. */
  readonly cacheBinding?: object | null;
  readonly cacheScopeKey?: string;
  /** Optional cross-node callback invoked whenever a public project cache entry is invalidated. */
  readonly onPublicProjectInvalidated?: (subdomain: string) => void;
  /** Public URL scheme for derived origins (default: `'https'`). */
  readonly scheme?: 'http' | 'https';
  readonly telemetryFlushIntervalMs?: number;
  readonly sitePortabilityFor?: (project: IProjectRecord) => ISitePortabilityHere | null;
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
  } catch (caught) {
    const err = Errors.toError(caught);
    throw new PlatformConfigError(`PLATFORM_PROVIDERS is not JSON: ${err.message}`, err);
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
  } catch (caught) {
    throw new PlatformConfigError('DEFAULT_SERVICES is not JSON: [{"publisher": "https://…", "brand": "…"}]', Errors.toError(caught));
  }
  if (
    !Array.isArray(parsed)
    || !parsed.every((s: { publisher?: unknown; brand?: unknown }) => typeof s?.publisher === 'string'
      && /^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(s.publisher)
      && typeof s.brand === 'string'
      && isValidPackageName(s.brand))
  ) {
    throw new PlatformConfigError('DEFAULT_SERVICES: a list of {"publisher": "<a site\'s origin>", "brand": "<its palette>"}');
  }
  return (parsed as IDefaultService[]).map(({ publisher, brand }) => ({ publisher, brand }));
}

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
  const cachedLookup = async (cacheKey: string, load: () => Promise<IProjectRecord | null>): Promise<IProjectRecord | null> => {
    const now = Date.now();
    const hit = records.get(cacheKey);
    if (hit && now - hit.at < PUBLIC_PROJECT_TTL_MS) return hit.value;
    const loaded = await load();
    if (loaded && loaded.status === 'active' && loaded.ready === true) {
      if (records.size >= 256) records.delete(records.keys().next().value!);
      records.set(cacheKey, { at: now, value: loaded });
    } else {
      records.delete(cacheKey);
    }
    return loaded;
  };
  const bySubdomain = (subdomain: string): Promise<IProjectRecord | null> => cachedLookup(`${scopeKey}\0${subdomain}`, () => inner.bySubdomain(subdomain));
  const byCustomDomain = (domain: string): Promise<IProjectRecord | null> => cachedLookup(`${scopeKey}\0domain:${domain.trim().toLowerCase()}`, () => inner.byCustomDomain(domain));
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'bySubdomain') return bySubdomain;
      if (prop === 'byCustomDomain') return byCustomDomain;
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
  const normalized = subdomain.trim().toLowerCase();
  if (scopeKey !== undefined) {
    records.delete(`${scopeKey}\0${subdomain}`);
    records.delete(`${scopeKey}\0domain:${normalized}`);
    return;
  }
  for (const key of [...records.keys()]) {
    if (key.endsWith(`\0${subdomain}`) || key.endsWith(`\0domain:${normalized}`)) records.delete(key);
  }
}

function normalizedOrigin(raw: string | undefined): string | null {
  return (raw ?? '').trim().replace(/\/+$/, '') || null;
}

function githubAppOf(env: Pick<IPortablePlatformEnv, 'GITHUB_APP_ID' | 'GITHUB_APP_PRIVATE_KEY'>): IGithubApp | null {
  return env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY
    ? { appId: env.GITHUB_APP_ID.trim(), privateKey: env.GITHUB_APP_PRIVATE_KEY }
    : null;
}

function editPagesOf(raw: string | undefined): readonly string[] {
  const editPages = (raw ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  return editPages.length ? editPages : DEFAULT_EDIT_PAGES;
}

function platformRegistryOf(ports: IPlatformPorts, freshRegistry: boolean): IProjectRegistry {
  if (!ports.registryDb) {
    throw new PlatformConfigError('the project registry is not bound: REGISTRY_DATABASE, or REGISTRY_OBJECT with explicit REGISTRY_OBJECT_NAME');
  }
  return freshRegistry
    ? new CachedRegistry(new SqlRegistry(ports.registryDb))
    : publicRegistryFor(ports.registryDb, ports.cacheBinding, ports.cacheScopeKey);
}

function normalizedDomain(raw: string | undefined): string | null {
  return (raw ?? '').trim().toLowerCase() || null;
}

function cabinetOriginOf(
  env: Pick<IPortablePlatformEnv, 'CABINET_ORIGIN'>,
  platformDomain: string | null,
  scheme: 'http' | 'https',
): string | null {
  return normalizedOrigin(env.CABINET_ORIGIN) ?? (platformDomain ? `${scheme}://${platformDomain}` : null);
}

/** Assembles a portable shared-platform config from env + Layer 1 ports. */
export function portablePlatformConfigOf(
  env: IPortablePlatformEnv,
  ports: IPlatformPorts,
  options?: { readonly freshRegistry?: boolean },
): IPortablePlatformConfig {
  const registry = platformRegistryOf(ports, Boolean(options?.freshRegistry));
  const projectsDomain = normalizedDomain(env.PROJECTS_DOMAIN);
  if (!projectsDomain) throw new PlatformConfigError('PROJECTS_DOMAIN is not set');
  const scheme = ports.scheme ?? 'https';
  const platformDomain = normalizedDomain(env.PLATFORM_DOMAIN);
  const cacheBinding = ports.cacheBinding;
  return {
    projectsDomain,
    defaultServices: defaultServicesOf(env.DEFAULT_SERVICES),
    platformDomain,
    cabinetOrigin: cabinetOriginOf(env, platformDomain, scheme),
    registry,
    invalidatePublicProject: cacheBinding || ports.onPublicProjectInvalidated
      ? (subdomain) => {
        invalidatePublicProjectRecord(cacheBinding, subdomain, ports.cacheScopeKey);
        ports.onPublicProjectInvalidated?.(subdomain);
      }
      : undefined,
    githubInstallations: new SqlGithubInstallations(ports.registryDb!),
    secrets: ports.secrets ?? null,
    storeTemplate: parseStoreTemplate(env.PLATFORM_PROVIDERS),
    sessionSecret: env.PROJECTS_SESSION_SECRET || null,
    authOrigin: normalizedOrigin(env.AUTH_ORIGIN),
    accountUrl: identityAccountUrlOf(env),
    editPages: editPagesOf(env.EDIT_PAGES),
    loader: env.LOADER ?? null,
    translator: ports.translator ?? null,
    publicActions: ports.publicActions ?? null,
    api: env.API ?? null,
    apiOrigin: normalizedOrigin(env.API_ORIGIN),
    githubApp: githubAppOf(env),
    telemetry: hostTelemetryOf(env, { flushIntervalMs: ports.telemetryFlushIntervalMs }),
    sitePortabilityFor: ports.sitePortabilityFor,
  };
}
