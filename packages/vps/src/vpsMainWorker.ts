import {
  AuthServiceHttp,
  IdentityApiAccess,
  SqlBrowserSessionStore,
  apiIdentityDiscovery,
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  hostResourceMetadata,
  identityAddressListOf,
  identityConfigOf,
  identityConsumerConfigOf,
  identityConsumerOf,
  identityInternalSecretOf,
  identityInvitationTtlOf,
  identityVerifierOf,
  isHostResourceMetadata,
} from '@mosetta/auth-service';
import type { IIdentityConsumerEnv, IPortableIdentityEnv } from '@mosetta/auth-service';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import {
  codeIoFetch,
  personalPlatformRuntimeOf,
  portablePersonalMemoryFetch,
  rootCodeIoRuntime,
} from '@mosetta/host-platform/authorities';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import { closedTo, platformAuthorityFetch } from '@mosetta/host-platform/host';
import type { IRateLimiter } from '@mosetta/host-platform/host';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import { portableStartServices } from '@mosetta/host-platform/orchestrators';
import { projectPermissions } from '@mosetta/host-platform/permissions';
import { HttpBuildCoordinator, providersFor } from '@mosetta/host-platform/platform';
import {
  HostRunnerCache,
  PlatformRunnerPool,
  apiIdentitySettingsOf,
  createApiCodeReach,
  createApiReady,
  createApiSiteReach,
  createPlatformInternalHttp,
  handleHostCallerOutbound,
  handlePlatformCallerOutbound,
  handlePlatformPreviewRead,
  handlePlatformResourceReadInvocation,
  parseStoreTemplate,
  personalPlatformConfigOf,
  platformAddressListOf,
  platformContentSourcePolicyOf,
  platformInternalSecretOf,
  platformPreviewKeyOf,
  platformSourcePoliciesOf,
  portableApiCodeIoConfigOf,
  portableApiConfigOf,
  portableApiMigrationTargetOf,
  portablePlatformConfigOf,
  portablePlatformContentFor,
  portablePlatformControlAuthorityOf,
  portablePlatformPreviewConfigOf,
  portablePlatformPreviewReadConfigOf,
  portablePlatformProjectMemoryFor,
  portablePlatformResourceReadConfig,
  portablePlatformSiteIconFor,
  portableProjectAuthorizationSourceOf,
  portableProjectConfigOf,
  projectSecretsOf,
  serveApiGateway,
  serveDedicatedProject,
  servePlatformProject,
  servePlatformRequest,
} from '@mosetta/host-platform/wiring';
import type {
  IPortableApiEnv,
  IPortablePlatformConfig,
  IPortablePlatformEnv,
  IPortableProjectEnv,
  IPrivateServiceAdmission,
  IRootProjectTemplateData,
} from '@mosetta/host-platform/wiring';
import { IdentityError } from '@mosetta/identity';
import {
  CODE_INSTRUCTIONS,
  MCP_PATH,
  MEMORY_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
  codeTools,
  contentTools,
  latestEditorContent,
  memoryTools,
  serveMcp,
  siteCaller,
} from '@mosetta/mcp';
import {
  assertPublishedMedia,
  bindMediaInternal,
  createManagedMediaBinding,
  hostMediaThrough,
  portableRootMediaAvailable,
  serveMediaInternal,
} from '@mosetta/media';
import type { IPortableMediaRuntime } from '@mosetta/media';
import { EMPTY_SHA256_HEX, S3Client, S3MediaStorageBackend, signS3Request } from '@mosetta/s3-media';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { TDatabaseGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import {
  SERVICE_IO_INTERNAL_MIGRATIONS,
  SERVICE_TECHNICAL_INTERNAL_MIGRATIONS,
  connectionsOver,
  createPlatformServiceHostRuntime,
  portableServiceInstallationsOf,
  portableServiceManagementOf,
  portableServiceTechnicalOf,
  serviceCallFor,
  serviceCallbackFetch,
  serviceInvocationFetch,
} from '@mosetta/services';
import type { IServiceHostRuntime } from '@mosetta/services';
import { HranaDatabaseRpc, HranaNamespacePool, HranaSqlDatabase } from '@mosetta/sqlite-http';
import type { IS3Credentials } from '@mosetta/stores';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IManagedMediaProfile, ISqlDatabase } from '@mosetta/tenancy';
import { VPS_CLIENT_IP_HEADER, caddyClientIp } from './clientIp';
import { createDevIdp } from './devIdp';
import type { IDevIdp } from './devIdp';
import { EdgeRuntimeWorkerLoader, VPS_CAPABILITY_PATH } from './edgeRuntimeLoader';
import type { IEdgeRuntimeHost } from './edgeRuntimeLoader';
import { createVpsHostContext, createVpsHostExports } from './exportsBridge';
import { InMemoryRateLimiter } from './rateLimiter';

/** Standard VPS / local-docker environment contract shared with `deploy/vps` and `deploy/local`. */
export interface IVpsEnv {
  readonly PLATFORM_DOMAIN?: string;
  readonly PROJECTS_DOMAIN?: string;
  readonly SQLD_URL?: string;
  readonly SQLD_NAMESPACE_URL?: string;
  readonly SQLD_AUTH_TOKEN?: string;
  readonly SQLD_ADMIN_URL?: string;
  readonly SQLD_ADMIN_AUTH_TOKEN?: string;
  readonly SQLD_NAMESPACE_MODE?: 'header' | 'subdomain' | 'path';
  readonly S3_INTERNAL_ENDPOINT?: string;
  readonly S3_PUBLIC_ENDPOINT?: string;
  readonly S3_ACCESS_KEY_ID?: string;
  readonly S3_SECRET_ACCESS_KEY?: string;
  readonly S3_REGION?: string;
  readonly S3_BUCKET_PROJECTS?: string;
  readonly S3_BUCKET_CODE?: string;
  readonly S3_BUCKET_CODE_PRIVATE?: string;
  readonly S3_BUCKET_CDN?: string;
  readonly GARAGE_WEB_ENDPOINT?: string;
  readonly GARAGE_WEB_DOMAIN?: string;
  readonly CODE_PUBLIC_ORIGIN?: string;
  readonly CDN_PUBLIC_ORIGIN?: string;
  readonly SECRETS_KEY?: string;
  readonly PLATFORM_INTERNAL_SECRET?: string;
  readonly IDENTITY_INTERNAL_SECRET?: string;
  readonly IDENTITY_SIGNING_KEYS?: string;
  readonly IDENTITY_ACTIVE_KID?: string;
  readonly IDENTITY_AUDIENCE?: string;
  readonly AUTHORIZATION_TTL_MS?: string;
  readonly INVITATION_TTL_SECONDS?: string;
  readonly LONG_SESSION_SUBJECTS?: string;
  readonly PREVIEW_SIGNING_KEY?: string;
  readonly COOKIE_SIGNING_KEY?: string;
  readonly OIDC_ISSUER?: string;
  readonly OIDC_CLIENT_ID?: string;
  readonly OIDC_CLIENT_SECRET?: string;
  readonly OIDC_CLIENT_AUTH?: 'client_secret_post' | 'client_secret_basic';
  readonly OIDC_IDENTITY_ADAPTER?: 'none' | 'workos';
  readonly WORKOS_API_KEY?: string;
  readonly DEV_IDP_ENABLED?: string;
  readonly DEV_IDP_ORIGIN?: string;
  readonly DEV_IDP_PRIVATE_JWK?: string;
  readonly BUILDER_URL?: string;
  readonly BUILDER_VERSION?: string;
  readonly EDGE_ISOLATES_DIR?: string;
  readonly EDGE_MAX_WARM_ISOLATES?: string;
  readonly EDGE_CAP_PORT?: string;
  readonly CABINET_PROJECT?: string;
  readonly CABINET_SITE?: string;
  readonly LANDING_SITE?: string;
  readonly PLATFORM_PROVIDERS?: string;
  readonly API_PROVIDERS?: string;
  readonly PUBLISH_TARGETS?: string;
  readonly DEFAULT_SERVICES?: string;
  readonly EDIT_PAGES?: string;
  readonly ALLOWED_IPS?: string;
  readonly ROOT_SOURCE_MODE?: string;
  readonly ROOT_PROJECT_TEMPLATE?: string | IRootProjectTemplateData;
  readonly OPERATOR_PERMISSION?: string;
  readonly NPM_REGISTRY?: string;
  readonly GITHUB_APP_ID?: string;
  readonly GITHUB_APP_PRIVATE_KEY?: string;
  readonly SCREENSHOT_SERVICE_URL?: string;
  readonly SCREENSHOT_SERVICE_TOKEN?: string;
  readonly TELEMETRY_INGEST_URL?: string;
  readonly TELEMETRY_INGEST_SECRET?: string;
  readonly TELEMETRY_BROWSER_INGEST_URL?: string;
  readonly CLOUDFLARE_API_TOKEN?: string;
  readonly CLOUDFLARE_ACCOUNT_ID?: string;
  readonly PUBLIC_SCHEME?: 'http' | 'https';
  readonly ALLOW_INSECURE_ENDPOINTS?: string;
  readonly PORT?: string;
}

export interface IVpsNamespaceDatabasePool {
  rpcFor(projectId: string): IDatabaseRpc;
  ensureRpcFor?(projectId: string): Promise<IDatabaseRpc>;
}

/** Injectable runtime overrides for testing or custom embeddings of `createVpsMainHandler`. */
export interface IVpsRuntime {
  readonly loader?: EdgeRuntimeWorkerLoader;
  readonly edgeHost?: IEdgeRuntimeHost;
  readonly registryDb?: ISqlDatabase;
  readonly registryRpc?: IDatabaseRpc;
  readonly appDbPool?: IVpsNamespaceDatabasePool;
  readonly internalDbPool?: IVpsNamespaceDatabasePool;
  readonly rateLimiter?: IRateLimiter;
  readonly fetchImpl?: typeof fetch;
  readonly waitUntil?: (work: Promise<unknown>) => void;
  readonly now?: () => number;
}

export type TVpsMainHandler = ((request: Request) => Promise<Response>) & {
  readonly loader: EdgeRuntimeWorkerLoader;
  readonly devIdp: IDevIdp | null;
  readonly internalFetch: typeof fetch;
  dispose(): void;
};

export const VPS_HEALTH_PATH = '/__mosetta_vps_health__';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function normalizeOrigin(raw: string | undefined, fallback: string): string {
  const chosen = (raw ?? '').trim() || fallback;
  return chosen.replace(/\/+$/, '');
}

function normalizeHostname(raw: string | undefined, fallback: string): string {
  const value = (raw ?? '').trim();
  if (!value) return fallback;
  if (/^https?:\/\//i.test(value)) {
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      return fallback;
    }
  }
  return value.replace(/\/+$/, '').toLowerCase();
}

function resolveRootProjectTemplate(
  raw: string | IRootProjectTemplateData | undefined,
  devIdpEnabled: boolean,
): IRootProjectTemplateData {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    return JSON.parse(raw) as IRootProjectTemplateData;
  }
  return {
    templateSubdomain: 'template',
    templateEntities: [
      { kind: 'prefabs', name: 'theme' },
      { kind: 'pages', name: 'home' },
      { kind: 'pages', name: 'mcp' },
      { kind: 'pages', name: 'workbench', locked: true },
      { kind: 'pages', name: 'workbenchEditor', locked: true },
      { kind: 'pages', name: 'workbenchList', locked: true },
      { kind: 'pages', name: 'workbenchTelemetry', locked: true },
      { kind: 'pages', name: 'workbenchTelemetryEvents', locked: true },
      { kind: 'pages', name: 'workbenchTelemetryMetrics', locked: true },
      { kind: 'pages', name: 'workbenchTelemetryCatalog', locked: true },
    ],
    configurationId: 'mosetta-template-v1',
    storageBucket: null,
    newcomerLimit: devIdpEnabled ? 10 : 1,
  };
}

function matchPublicOriginKey(url: URL, originBase: string): string | null {
  if (!originBase) return null;
  let parsed: URL;
  try {
    parsed = new URL(originBase);
  } catch {
    return null;
  }
  if (url.origin !== parsed.origin) return null;
  const basePath = parsed.pathname.replace(/\/+$/, '');
  let rel: string;
  if (basePath) {
    if (!url.pathname.startsWith(`${basePath}/`)) return null;
    rel = url.pathname.slice(basePath.length + 1);
  } else {
    rel = url.pathname.replace(/^\/+/, '');
  }
  if (!rel) return null;
  return rel.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }).join('/');
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim() || !/^\d+$/.test(raw.trim())) return fallback;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return true;
  const trimmed = address.trim().toLowerCase();
  return trimmed === '127.0.0.1' || trimmed === '::1' || trimmed === '::ffff:127.0.0.1';
}

function isLoopbackCapabilityRequest(request: Request, url: URL): boolean {
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return false;
  const realIp = request.headers.get('x-real-ip');
  if (realIp && !isLoopbackAddress(realIp)) return false;
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded && !isLoopbackAddress(forwarded.split(',')[0])) return false;
  return true;
}

function s3CredentialsOf(env: IVpsEnv): IS3Credentials | null {
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) return null;
  return { accessKeyId, secretAccessKey };
}

function s3ProviderEndpointOf(internalEndpoint: string): string {
  // AWS SigV4 signs the Host header, never the scheme. Using an https:// virtual
  // origin for container-internal http:// S3 sidecars (e.g. http://garage:3900)
  // satisfies strict HTTPS source-policy validation in OriginSourcePolicies /
  // PersonalMemoryReleases while internalLoopbackFetch rewrites only the scheme
  // back to http:// before reaching the private sidecar network.
  if (internalEndpoint.startsWith('http://')) {
    return `https://${internalEndpoint.slice('http://'.length)}`;
  }
  return internalEndpoint;
}

function buildDefaultPlatformProviders(env: IVpsEnv, scheme: 'http' | 'https'): string | undefined {
  const internalEndpoint = env.S3_INTERNAL_ENDPOINT?.trim().replace(/\/+$/, '');
  const publicEndpoint = env.S3_PUBLIC_ENDPOINT?.trim().replace(/\/+$/, '');
  const credentials = s3CredentialsOf(env);
  if (!internalEndpoint || !credentials) return undefined;
  const providerEndpoint = s3ProviderEndpointOf(internalEndpoint);

  const projectsBucket = env.S3_BUCKET_PROJECTS?.trim() || 'mosetta-projects';
  const codeBucket = env.S3_BUCKET_CODE?.trim() || 'mosetta-code';
  const codePrivateBucket = env.S3_BUCKET_CODE_PRIVATE?.trim() || 'mosetta-code-private';
  const cdnBucket = env.S3_BUCKET_CDN?.trim() || 'mosetta-cdn';
  const platformDomain = (env.PLATFORM_DOMAIN ?? '').trim().toLowerCase();
  const codeOrigin = normalizeOrigin(
    env.CODE_PUBLIC_ORIGIN,
    publicEndpoint ? `${publicEndpoint}/${codeBucket}` : (platformDomain ? `${scheme}://code.${platformDomain}` : `${internalEndpoint}/${codeBucket}`),
  );
  const cdnOrigin = normalizeOrigin(
    env.CDN_PUBLIC_ORIGIN,
    publicEndpoint ? `${publicEndpoint}/${cdnBucket}` : (platformDomain ? `${scheme}://cdn.${platformDomain}` : `${internalEndpoint}/${cdnBucket}`),
  );

  return JSON.stringify([
    {
      name: 'platform-public',
      store: 'public-code',
      intent: 'read',
      connector: { transport: 'web', url: `${codeOrigin}/platform/` },
    },
    {
      name: 'platform-private',
      store: 'private-code',
      intent: 'read',
      connector: {
        transport: 's3',
        endpoint: `${providerEndpoint}/`,
        bucket: codePrivateBucket,
        prefix: 'platform/',
        credentials,
      },
    },
    {
      name: 'project-content',
      store: 'content',
      intent: 'read-write',
      connector: {
        transport: 's3',
        endpoint: `${providerEndpoint}/`,
        bucket: projectsBucket,
        prefix: '{contentPrefix}',
        credentials,
      },
    },
    {
      name: 'project-media',
      store: 'media',
      intent: 'read-write',
      connector: {
        transport: 's3',
        endpoint: `${providerEndpoint}/`,
        bucket: cdnBucket,
        prefix: 'projects/{projectId}/',
        credentials,
      },
    },
    {
      name: 'project-media-public',
      store: 'media',
      intent: 'read',
      connector: { transport: 'web', url: `${cdnOrigin}/projects/{projectId}/` },
    },
    {
      name: 'palette-public',
      store: 'public-code',
      intent: 'read',
      connector: { transport: 'web', url: `${codeOrigin}/palettes/{palette}/` },
    },
    {
      name: 'palette-private',
      store: 'private-code',
      intent: 'read',
      connector: {
        transport: 's3',
        endpoint: `${providerEndpoint}/`,
        bucket: codePrivateBucket,
        prefix: 'palettes/{palette}/',
        credentials,
      },
    },
  ]);
}

function buildDefaultApiProviders(env: IVpsEnv, scheme: 'http' | 'https'): string | undefined {
  const internalEndpoint = env.S3_INTERNAL_ENDPOINT?.trim().replace(/\/+$/, '');
  const publicEndpoint = env.S3_PUBLIC_ENDPOINT?.trim().replace(/\/+$/, '');
  const credentials = s3CredentialsOf(env);
  if (!internalEndpoint || !credentials) return undefined;
  const providerEndpoint = s3ProviderEndpointOf(internalEndpoint);

  const codeBucket = env.S3_BUCKET_CODE?.trim() || 'mosetta-code';
  const codePrivateBucket = env.S3_BUCKET_CODE_PRIVATE?.trim() || 'mosetta-code-private';
  const platformDomain = (env.PLATFORM_DOMAIN ?? '').trim().toLowerCase();
  const codeOrigin = normalizeOrigin(
    env.CODE_PUBLIC_ORIGIN,
    publicEndpoint ? `${publicEndpoint}/${codeBucket}` : (platformDomain ? `${scheme}://code.${platformDomain}` : `${internalEndpoint}/${codeBucket}`),
  );
  return JSON.stringify([
    {
      name: 'api-public',
      store: 'public-code',
      intent: 'read',
      connector: { transport: 'web', url: `${codeOrigin}/api/` },
    },
    {
      name: 'api-private',
      store: 'private-code',
      intent: 'read',
      connector: {
        transport: 's3',
        endpoint: `${providerEndpoint}/`,
        bucket: codePrivateBucket,
        prefix: 'api/',
        credentials,
      },
    },
  ]);
}

function buildDefaultPublishTargets(env: IVpsEnv, scheme: 'http' | 'https'): string | undefined {
  const internalEndpoint = env.S3_INTERNAL_ENDPOINT?.trim().replace(/\/+$/, '');
  const publicEndpoint = env.S3_PUBLIC_ENDPOINT?.trim().replace(/\/+$/, '');
  const credentials = s3CredentialsOf(env);
  if (!internalEndpoint || !credentials) return undefined;
  const providerEndpoint = s3ProviderEndpointOf(internalEndpoint);

  const codeBucket = env.S3_BUCKET_CODE?.trim() || 'mosetta-code';
  const codePrivateBucket = env.S3_BUCKET_CODE_PRIVATE?.trim() || 'mosetta-code-private';
  const platformDomain = (env.PLATFORM_DOMAIN ?? '').trim().toLowerCase();
  const codeOrigin = normalizeOrigin(
    env.CODE_PUBLIC_ORIGIN,
    publicEndpoint ? `${publicEndpoint}/${codeBucket}` : (platformDomain ? `${scheme}://code.${platformDomain}` : `${internalEndpoint}/${codeBucket}`),
  );
  const pair = (prefix: string) => [
    {
      name: 'public',
      store: 'public-code',
      intent: 'read-write',
      connector: {
        transport: 's3',
        endpoint: `${providerEndpoint}/`,
        bucket: codeBucket,
        prefix,
        credentials,
      },
    },
    {
      name: 'private',
      store: 'private-code',
      intent: 'read-write',
      connector: {
        transport: 's3',
        endpoint: `${providerEndpoint}/`,
        bucket: codePrivateBucket,
        prefix,
        credentials,
      },
    },
    {
      name: 'public-web',
      store: 'public-code',
      intent: 'read',
      connector: { transport: 'web', url: `${codeOrigin}/${prefix}` },
    },
  ];

  return JSON.stringify({
    platform: { providers: pair('platform/') },
    api: { providers: pair('api/') },
    palettes: { providers: pair('palettes/{palette}/') },
  });
}

function buildMediaProfile(env: IVpsEnv, scheme: 'http' | 'https'): IManagedMediaProfile | null {
  const internalEndpoint = env.S3_INTERNAL_ENDPOINT?.trim().replace(/\/+$/, '');
  const publicEndpoint = env.S3_PUBLIC_ENDPOINT?.trim().replace(/\/+$/, '') || internalEndpoint;
  const providerEndpoint = internalEndpoint ? s3ProviderEndpointOf(internalEndpoint) : publicEndpoint;
  if (!providerEndpoint) return null;
  const privateBucket = env.S3_BUCKET_PROJECTS?.trim() || 'mosetta-projects';
  const publicBucket = env.S3_BUCKET_CDN?.trim() || 'mosetta-cdn';
  const platformDomain = (env.PLATFORM_DOMAIN ?? '').trim().toLowerCase();
  const cdnOrigin = normalizeOrigin(
    env.CDN_PUBLIC_ORIGIN,
    platformDomain ? `${scheme}://cdn.${platformDomain}` : `${publicEndpoint}/${publicBucket}`,
  );
  return {
    id: 'vps-s3',
    endpoint: `${providerEndpoint}/`,
    privateBucket,
    publicBucket,
    publicBase: `${cdnOrigin}/`,
  };
}

function vpsDatabaseGrant(projectId: string, ctx?: IHostContext): TDatabaseGrant | undefined {
  const entrypoint = ctx?.exports?.DatabaseCapability as ((options: { readonly props: { readonly project: string } }) => unknown) | undefined;
  if (typeof entrypoint !== 'function' || !projectId) return undefined;
  return () => entrypoint({ props: { project: projectId } });
}

function hostIdentityDiscoveryFor(request: Request, issuerRaw: string | undefined, allowHttpLocal: boolean): Response | null {
  if (!isHostResourceMetadata(request)) return null;
  const raw = (issuerRaw ?? '').trim();
  let issuer: string | null = null;
  try {
    const url = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost');
    if (
      (url.protocol === 'https:' || (allowHttpLocal && url.protocol === 'http:' && local))
      && !url.username && !url.password && !url.search && !url.hash
    ) {
      issuer = raw;
    }
  } catch {
    // Leave issuer null when configuration is incomplete.
  }
  return hostResourceMetadata(request, issuer);
}

/**
 * Creates the unified multi-host VPS request handler for `supabase/edge-runtime`.
 *
 * Routes:
 * - `GET /__mosetta_vps_health__`: liveness + mode probe
 * - `/__mosetta_vps_cap__`: loopback-only capability bridge for dynamic user isolates
 * - `idp.<PLATFORM_DOMAIN>`: opt-in local Dev OIDC IdP (strictly gated by `DEV_IDP_ENABLED === '1'`)
 * - `auth.<PLATFORM_DOMAIN>`: `@mosetta/auth-service` (`AuthServiceHttp`)
 * - `api.<PLATFORM_DOMAIN>`: `@mosetta/host-platform` API gateway + `@mosetta/mcp`
 * - `platform.<PLATFORM_DOMAIN>` / `<PLATFORM_DOMAIN>`: cabinet & front-door host
 * - `*.<PROJECTS_DOMAIN>` / `<PROJECTS_DOMAIN>`: shared multi-tenant platform host
 */
export function createVpsMainHandler(env: IVpsEnv, runtime: IVpsRuntime = {}): TVpsMainHandler {
  const platformDomain = (env.PLATFORM_DOMAIN ?? '').trim().toLowerCase();
  const projectsDomain = (env.PROJECTS_DOMAIN ?? '').trim().toLowerCase();
  const scheme: 'http' | 'https' = env.PUBLIC_SCHEME === 'http' ? 'http' : 'https';
  const allowInsecure = env.ALLOW_INSECURE_ENDPOINTS === '1' || scheme === 'http';
  const devIdpEnabled = env.DEV_IDP_ENABLED === '1';

  const authHost = platformDomain ? `auth.${platformDomain}` : '';
  const apiHost = platformDomain ? `api.${platformDomain}` : '';
  const idpHost = platformDomain ? `idp.${platformDomain}` : '';
  const cabinetHost = platformDomain ? `platform.${platformDomain}` : '';

  const authOrigin = authHost ? `${scheme}://${authHost}` : '';
  const apiOrigin = apiHost ? `${scheme}://${apiHost}` : '';
  const cabinetOrigin = cabinetHost ? `${scheme}://${cabinetHost}` : (platformDomain ? `${scheme}://${platformDomain}` : '');
  const devIdpOrigin = devIdpEnabled
    ? normalizeOrigin(env.DEV_IDP_ORIGIN, idpHost ? `${scheme}://${idpHost}` : 'http://127.0.0.1:9000')
    : '';

  const internalSecret = env.IDENTITY_INTERNAL_SECRET?.trim() || env.PLATFORM_INTERNAL_SECRET?.trim() || undefined;
  const baseFetch = runtime.fetchImpl ?? fetch.bind(globalThis);
  const nowFn = runtime.now ?? Date.now;

  const s3InternalEndpoint = env.S3_INTERNAL_ENDPOINT?.trim().replace(/\/+$/, '') || '';
  const s3PublicEndpoint = env.S3_PUBLIC_ENDPOINT?.trim().replace(/\/+$/, '') || '';
  const s3Credentials = s3CredentialsOf(env);
  const s3Region = env.S3_REGION?.trim() || 'auto';
  const codeBucket = env.S3_BUCKET_CODE?.trim() || 'mosetta-code';
  const cdnBucket = env.S3_BUCKET_CDN?.trim() || 'mosetta-cdn';
  const garageWebEndpoint = env.GARAGE_WEB_ENDPOINT?.trim().replace(/\/+$/, '') || '';
  const garageWebDomain = env.GARAGE_WEB_DOMAIN?.trim().toLowerCase() || 'web.garage.internal';

  const codeOrigin = normalizeOrigin(
    env.CODE_PUBLIC_ORIGIN,
    s3PublicEndpoint
      ? `${s3PublicEndpoint}/${codeBucket}`
      : (platformDomain ? `${scheme}://code.${platformDomain}` : (s3InternalEndpoint ? `${s3InternalEndpoint}/${codeBucket}` : '')),
  );
  const cdnOrigin = normalizeOrigin(
    env.CDN_PUBLIC_ORIGIN,
    s3PublicEndpoint
      ? `${s3PublicEndpoint}/${cdnBucket}`
      : (platformDomain ? `${scheme}://cdn.${platformDomain}` : (s3InternalEndpoint ? `${s3InternalEndpoint}/${cdnBucket}` : '')),
  );

  const internalS3Client = s3InternalEndpoint && s3Credentials
    ? new S3Client({
      internalEndpoint: `${s3InternalEndpoint}/`,
      credentials: s3Credentials,
      region: s3Region,
      fetch: baseFetch,
      now: nowFn,
    })
    : null;

  // Opt-in local Dev OIDC Provider (never constructed when DEV_IDP_ENABLED !== '1').
  const devIdp: IDevIdp | null = devIdpEnabled
    ? createDevIdp({
      issuer: devIdpOrigin,
      clientId: env.OIDC_CLIENT_ID?.trim() || 'mosetta-local',
      clientSecret: env.OIDC_CLIENT_SECRET?.trim() || 'mosetta-local-secret',
      privateJwkJson: env.DEV_IDP_PRIVATE_JWK,
      now: runtime.now,
    })
    : null;

  // Forward-declared unified main handler reference for zero-TLS in-process container loopback fetches.
  let dispatchInternal: (request: Request) => Promise<Response> = () => Promise.resolve(new Response('Service unavailable', { status: 503 }));

  const fetchInternalBucketObject = async (bucket: string, key: string, req: Request): Promise<Response | null> => {
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return null;
    if (internalS3Client && s3Credentials) {
      const s3Url = internalS3Client.objectUrl(bucket, key, 'internal');
      const signed = await signS3Request({
        method,
        url: s3Url,
        credentials: s3Credentials,
        region: s3Region,
        payloadHash: EMPTY_SHA256_HEX,
        now: new Date(nowFn()),
      });
      const headers: Record<string, string> = { ...signed };
      const ifNoneMatch = req.headers.get('if-none-match');
      if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;
      const ifMatch = req.headers.get('if-match');
      if (ifMatch) headers['if-match'] = ifMatch;
      const range = req.headers.get('range');
      if (range) headers.range = range;
      return baseFetch(s3Url, { method, headers });
    }
    if (garageWebEndpoint) {
      const headers = new Headers();
      headers.set('host', `${bucket}.${garageWebDomain}`);
      const ifNoneMatch = req.headers.get('if-none-match');
      if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch);
      const ifMatch = req.headers.get('if-match');
      if (ifMatch) headers.set('if-match', ifMatch);
      const range = req.headers.get('range');
      if (range) headers.set('range', range);
      return baseFetch(`${garageWebEndpoint}/${key}`, { method, headers });
    }
    return null;
  };

  const s3InternalVirtualOrigin = s3InternalEndpoint.startsWith('http://')
    ? new URL(s3ProviderEndpointOf(s3InternalEndpoint)).origin
    : '';

  const internalLoopbackFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? (init ? new Request(input, init) : input) : new Request(input, init);
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return baseFetch(input, init);
    }

    if (s3InternalVirtualOrigin && url.origin === s3InternalVirtualOrigin) {
      const target = new URL(url.href);
      target.protocol = 'http:';
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      return baseFetch(new Request(target.href, {
        method: req.method,
        headers: req.headers,
        ...(hasBody ? { body: req.body } : {}),
      }));
    }

    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD') {
      const codeKey = matchPublicOriginKey(url, codeOrigin);
      if (codeKey) {
        const res = await fetchInternalBucketObject(codeBucket, codeKey, req);
        if (res) return res;
      }
      const cdnKey = matchPublicOriginKey(url, cdnOrigin);
      if (cdnKey) {
        const res = await fetchInternalBucketObject(cdnBucket, cdnKey, req);
        if (res) return res;
      }
    }

    const host = url.hostname.toLowerCase();
    if (devIdp && (url.origin === devIdp.issuer || (idpHost && host === idpHost))) {
      return devIdp.fetch(req);
    }

    const isInternalPlatformHost = Boolean(
      (authHost && host === authHost)
      || (apiHost && host === apiHost)
      || (cabinetHost && host === cabinetHost)
      || (platformDomain && host === platformDomain)
      || (projectsDomain && (host === projectsDomain || host.endsWith(`.${projectsDomain}`))),
    );
    if (isInternalPlatformHost) {
      return dispatchInternal(req);
    }

    return baseFetch(input, init);
  };

  const fetchImpl: typeof fetch = internalLoopbackFetch;

  const publicReadOrigins = [codeOrigin, cdnOrigin].filter(Boolean);
  const publicReadFetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const codeKey = matchPublicOriginKey(url, codeOrigin);
    if (codeKey) {
      const res = await fetchInternalBucketObject(codeBucket, codeKey, req);
      if (res) return res;
    }
    const cdnKey = matchPublicOriginKey(url, cdnOrigin);
    if (cdnKey) {
      const res = await fetchInternalBucketObject(cdnBucket, cdnKey, req);
      if (res) return res;
    }
    return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
  };

  const loader = runtime.loader ?? new EdgeRuntimeWorkerLoader(runtime.edgeHost, {
    isolatesDir: env.EDGE_ISOLATES_DIR?.trim() || '/var/lib/mosetta/isolates',
    maxWarmIsolates: parsePositiveInt(env.EDGE_MAX_WARM_ISOLATES, 64),
    capPort: parsePositiveInt(env.EDGE_CAP_PORT, parsePositiveInt(env.PORT, 9000)),
    now: runtime.now,
    publicReadOrigins,
    publicReadFetch,
  });

  const rateLimiter = runtime.rateLimiter ?? new InMemoryRateLimiter({ now: runtime.now });

  // Registry SQLite database + per-project business/internal namespace pools over sqld Hrana HTTP.
  const sqldUrl = env.SQLD_URL?.trim();
  const sqldNamespaceUrl = env.SQLD_NAMESPACE_URL?.trim() || sqldUrl;
  const sqldNamespaceMode = env.SQLD_NAMESPACE_MODE ?? (env.SQLD_NAMESPACE_URL?.trim() ? 'path' : 'header');
  const sqldToken = env.SQLD_AUTH_TOKEN?.trim() || undefined;
  const sqldAdminUrl = env.SQLD_ADMIN_URL?.trim() || undefined;
  const sqldAdminToken = env.SQLD_ADMIN_AUTH_TOKEN?.trim() || undefined;

  const registryDb: ISqlDatabase | null = runtime.registryDb
    ?? (sqldUrl ? new HranaSqlDatabase({ url: sqldUrl, authToken: sqldToken, fetchImpl: baseFetch }) : null);
  const registryRpc: IDatabaseRpc | null = runtime.registryRpc
    ?? (sqldUrl ? new HranaDatabaseRpc({ url: sqldUrl, authToken: sqldToken, fetchImpl: baseFetch }) : null);

  const appDbPool: IVpsNamespaceDatabasePool | null = runtime.appDbPool
    ?? (sqldUrl || sqldNamespaceUrl ? new HranaNamespacePool({
      baseUrl: sqldUrl,
      namespaceBaseUrl: sqldNamespaceUrl,
      authToken: sqldToken,
      namespaceMode: sqldNamespaceMode,
      namespacePrefix: 'app-',
      adminUrl: sqldAdminUrl,
      adminAuthToken: sqldAdminToken,
      fetchImpl: baseFetch,
    }) : null);

  const internalDbPool: IVpsNamespaceDatabasePool | null = runtime.internalDbPool
    ?? (sqldUrl || sqldNamespaceUrl ? new HranaNamespacePool({
      baseUrl: sqldUrl,
      namespaceBaseUrl: sqldNamespaceUrl,
      authToken: sqldToken,
      namespaceMode: sqldNamespaceMode,
      namespacePrefix: 'internal-',
      adminUrl: sqldAdminUrl,
      adminAuthToken: sqldAdminToken,
      fetchImpl: baseFetch,
    }) : null);

  const lazyRpcFor = (pool: IVpsNamespaceDatabasePool | null, projectId: string): IDatabaseRpc | null => {
    if (!pool) return null;
    if (typeof pool.ensureRpcFor !== 'function') return pool.rpcFor(projectId);
    const ensure = () => pool.ensureRpcFor!(projectId);
    return {
      query: async (sql, params) => (await ensure()).query(sql, params),
      batch: async (statements) => (await ensure()).batch(statements),
      migrate: async (migrations) => (await ensure()).migrate(migrations),
    };
  };

  const openAppDatabase = (projectId: string): IDatabaseRpc | null => lazyRpcFor(appDbPool, projectId);
  const openInternalDatabase = (projectId: string): IDatabaseRpc | null => lazyRpcFor(internalDbPool, projectId);

  const templateData = resolveRootProjectTemplate(env.ROOT_PROJECT_TEMPLATE, devIdpEnabled);

  const platformProvidersRaw = env.PLATFORM_PROVIDERS?.trim() || buildDefaultPlatformProviders(env, scheme);
  const apiProvidersRaw = env.API_PROVIDERS?.trim() || buildDefaultApiProviders(env, scheme);
  const publishTargetsRaw = env.PUBLISH_TARGETS?.trim() || buildDefaultPublishTargets(env, scheme);

  const platformCodeBase = codeOrigin ? `${codeOrigin}/platform/` : '';

  const mediaProfile = buildMediaProfile(env, scheme);
  const s3MediaBackend = mediaProfile
    ? new S3MediaStorageBackend({
      profile: mediaProfile,
      internalEndpoint: env.S3_INTERNAL_ENDPOINT?.trim() || undefined,
      presignEndpoint: env.S3_PUBLIC_ENDPOINT?.trim() || undefined,
      region: s3Region,
      credentials: s3Credentials ?? undefined,
      allowInsecureEndpoints: allowInsecure,
      fetch: baseFetch,
      now: runtime.now,
    })
    : null;

  const platformRunnerPool = new PlatformRunnerPool();
  const cabinetRunnerCache = new HostRunnerCache();

  // Forward-declared in-process loopback fetchers so auth <-> platform <-> api avoid extra TCP/TLS hops.
  let handleAuthRequest: (request: Request) => Promise<Response> = () => Promise.resolve(new Response('Auth service unavailable', { status: 503 }));
  let handleApiRequest: (request: Request) => Promise<Response> = () => Promise.resolve(new Response('API service unavailable', { status: 503 }));
  let handlePlatformRequest: (request: Request) => Promise<Response> = () => Promise.resolve(new Response('Platform service unavailable', { status: 503 }));

  const authFetcher: IHttpFetcher = { fetch: (req) => handleAuthRequest(req) };
  const apiFetcher: IHttpFetcher = { fetch: (req) => handleApiRequest(req) };
  const platformFetcher: IHttpFetcher = { fetch: (req) => handlePlatformRequest(req) };

  const identityConsumerEnv: IIdentityConsumerEnv = {
    IDENTITY_ISSUER: authOrigin || undefined,
    IDENTITY_AUDIENCE: env.IDENTITY_AUDIENCE?.trim() || 'mosetta',
    AUTHORIZATION_TTL_MS: env.AUTHORIZATION_TTL_MS,
    IDENTITY_INTERNAL_SECRET: internalSecret,
    IDENTITY_AUTHORITY: authFetcher,
  };

  let discoveredCabinetId: { readonly value: string | null; readonly at: number } | null = null;
  const resolveCabinetProjectId = async (): Promise<string | undefined> => {
    const explicit = env.CABINET_PROJECT?.trim();
    if (explicit) return explicit;
    if (!registryDb) return undefined;
    const at = (runtime.now ?? Date.now)();
    if (discoveredCabinetId && at - discoveredCabinetId.at < 10_000) {
      return discoveredCabinetId.value ?? undefined;
    }
    try {
      const found = await new SqlRegistry(registryDb).bySubdomain('cabinet');
      const id = found?.status === 'active' && found.ready === true ? found.id : null;
      discoveredCabinetId = { value: id, at };
      return id ?? undefined;
    } catch {
      return undefined;
    }
  };

  const currentCabinetProjectIdSync = (): string | undefined => env.CABINET_PROJECT?.trim() || discoveredCabinetId?.value || undefined;

  const platformEnvOf = (): IPortablePlatformEnv => ({
    CABINET_PROJECT: currentCabinetProjectIdSync(),
    ROOT_PROJECT_TEMPLATE: templateData,
    LOADER: loader,
    ALLOWED_IPS: env.ALLOWED_IPS,
    PLATFORM_PROVIDERS: platformProvidersRaw,
    PROJECTS_SESSION_SECRET: env.PREVIEW_SIGNING_KEY?.trim() || env.COOKIE_SIGNING_KEY?.trim() || undefined,
    DEFAULT_SERVICES: env.DEFAULT_SERVICES,
    AUTH_ORIGIN: authOrigin || undefined,
    IDENTITY_ISSUER: authOrigin || undefined,
    IDENTITY_INTERNAL_SECRET: internalSecret,
    PROJECTS_DOMAIN: projectsDomain || undefined,
    PLATFORM_DOMAIN: platformDomain || undefined,
    CABINET_ORIGIN: cabinetOrigin || undefined,
    EDIT_PAGES: env.EDIT_PAGES,
    GITHUB_APP_ID: env.GITHUB_APP_ID,
    GITHUB_APP_PRIVATE_KEY: env.GITHUB_APP_PRIVATE_KEY,
    ROOT_SOURCE_MODE: env.ROOT_SOURCE_MODE?.trim() || 'origin',
    API: apiFetcher,
    API_ORIGIN: apiOrigin || undefined,
    TELEMETRY_INGEST_URL: env.TELEMETRY_INGEST_URL?.trim() || undefined,
    TELEMETRY_INGEST_SECRET: env.TELEMETRY_INGEST_SECRET?.trim() || undefined,
    TELEMETRY_BROWSER_INGEST_URL: env.TELEMETRY_BROWSER_INGEST_URL?.trim() || undefined,
  });

  const platformSecretsOf = () => projectSecretsOf(registryDb, { SECRETS_KEY: env.SECRETS_KEY });

  const platformConfigOf = (options?: { readonly freshRegistry?: boolean }): IPortablePlatformConfig => portablePlatformConfigOf(
    platformEnvOf(),
    {
      registryDb,
      publicActions: rateLimiter,
      secrets: platformSecretsOf(),
      cacheBinding: registryDb,
      cacheScopeKey: 'vps',
      scheme,
      telemetryFlushIntervalMs: 1500,
    },
    options,
  );

  const personalConfigOf = () => personalPlatformConfigOf(platformEnvOf(), () => registryDb);
  const contentSourcePolicyOf = (): IRootSourcePolicyPort | undefined => platformContentSourcePolicyOf(platformEnvOf(), () => registryDb);

  const platformAuthorityCtx = (platform: IPortablePlatformConfig) => {
    if (!registryDb) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return {
      database: registryDb,
      platform,
      verifier: identityVerifierOf(identityConsumerEnv),
      ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
      sourcePolicy: contentSourcePolicyOf(),
      contentFetch: fetchImpl,
      internalDatabase: openInternalDatabase,
    };
  };

  const platformMediaRuntimeOf = (): IPortableMediaRuntime => {
    if (!registryDb || !s3MediaBackend || !platformProvidersRaw) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const template = parseStoreTemplate(platformProvidersRaw);
    return {
      database: registryDb,
      backend: s3MediaBackend,
      permissions: projectPermissions,
      verifier: () => ({
        verifier: identityVerifierOf(identityConsumerEnv),
        ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
      }),
      providers: (project) => providersFor(template, project),
      previewKey: env.PREVIEW_SIGNING_KEY?.trim() || '',
      sourcePolicy: contentSourcePolicyOf() ?? null,
    };
  };

  const platformControlAuthority = () => portablePlatformControlAuthorityOf({
    database: registryDb,
    cabinetProjectId: currentCabinetProjectIdSync(),
    hasSourcePolicyConfig: Boolean((env.ROOT_SOURCE_MODE?.trim() || 'origin') === 'origin'),
    policies: () => personalPlatformRuntimeOf(personalConfigOf())?.policies(),
    platform: () => platformConfigOf(),
    verifier: () => identityVerifierOf(identityConsumerEnv),
    ttlMs: () => identityConsumerConfigOf(identityConsumerEnv).ttlMs,
    contentFetch: () => fetchImpl,
    internalDatabase: openInternalDatabase,
    hasInternalDatabase: Boolean(internalDbPool),
    templateData,
    createMediaBinding: (project, providers) => createManagedMediaBinding(
      mediaProfile,
      project,
      providers,
      {
        allowInsecureEndpoint: allowInsecure,
        publicEndpoint: env.S3_PUBLIC_ENDPOINT?.trim() || undefined,
      },
    ),
    assertPublishedMedia: (database, projectId, document) => assertPublishedMedia(database, projectId, document),
    internalMigrations: [...SERVICE_IO_INTERNAL_MIGRATIONS, ...SERVICE_TECHNICAL_INTERNAL_MIGRATIONS],
    startServices: portableStartServices,
  });

  const resourceReadConfigOf = () => portablePlatformResourceReadConfig(platformAuthorityCtx(platformConfigOf()));
  const previewConfigOf = () => portablePlatformPreviewConfigOf(platformAuthorityCtx(platformConfigOf()), env.PREVIEW_SIGNING_KEY?.trim() || '');
  const previewReadConfigOf = () => {
    if (!registryDb) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return portablePlatformPreviewReadConfigOf(registryDb, platformConfigOf(), env.PREVIEW_SIGNING_KEY?.trim() || '');
  };

  const platformInternalHttp = () => createPlatformInternalHttp({
    internalSecret,
    contentSourcePolicy: contentSourcePolicyOf,
    contentFor: (projectId, source) => portablePlatformContentFor(projectId, platformAuthorityCtx(platformConfigOf()), source),
    siteIconFor: (projectId, source) => portablePlatformSiteIconFor(projectId, platformAuthorityCtx(platformConfigOf()), source),
    projectMemoryFor: (projectId, source) => portablePlatformProjectMemoryFor(projectId, platformAuthorityCtx(platformConfigOf()), source),
    personalPlatformRuntime: () => personalPlatformRuntimeOf(personalConfigOf()),
    personalMemoryFetch: (req, props, rt) => portablePersonalMemoryFetch(
      req,
      (original) => identityConsumerOf(identityConsumerEnv).interactive(original),
      props,
      rt,
    ),
    controlAuthority: platformControlAuthority,
    resourceReadConfig: resourceReadConfigOf,
    previewConfig: previewConfigOf,
    previewReadConfig: previewReadConfigOf,
    contentFetch: () => fetchImpl,
    bindMedia: (projectId, source) => bindMediaInternal(contentSourcePolicyOf(), projectId, source),
    serveMedia: (req, props) => serveMediaInternal(req, platformMediaRuntimeOf, props),
    onError: (error) => IdentityHostAccess.failure(error),
  });

  const projectAuthorizationSource = () => portableProjectAuthorizationSourceOf({
    database: () => registryDb,
    platform: () => platformConfigOf({ freshRegistry: true }),
  });

  // Forward-declared platform context so CallerOutbound / ServiceInvocation can re-enter servePlatform.
  let platformCtx: IHostContext;

  const servePlatform = (
    request: Request,
    service?: IPrivateServiceAdmission,
    contentSource?: IRootSourceAdmission,
  ): Promise<Response> => servePlatformProject(request, {
    ctx: platformCtx,
    service,
    contentSource,
    scheme,
    internalSecret,
    runnerPool: platformRunnerPool,
    databaseGrant: vpsDatabaseGrant,
    clientIp: caddyClientIp,
    platformConfig: (opts) => platformConfigOf(opts),
    identityDiscovery: (req) => hostIdentityDiscoveryFor(req, authOrigin, allowInsecure),
    createIdentity: (req, config) => authOrigin
      ? new IdentityHostAccess(req, config.projectId ?? 'site', identityConsumerEnv, { editPages: config.editPages })
      : null,
    sourcePolicies: () => platformSourcePoliciesOf(platformEnvOf()),
    contentSourcePolicy: contentSourcePolicyOf,
    personalPlatformRuntime: () => personalPlatformRuntimeOf(personalConfigOf()),
    controlAuthority: platformControlAuthority,
    previewConfig: previewConfigOf,
    previewReadConfig: previewReadConfigOf,
    resourceReadConfig: resourceReadConfigOf,
    contentFetch: () => fetchImpl,
    contentFor: (projectId, platform, source) => portablePlatformContentFor(projectId, platformAuthorityCtx(platform), source),
    siteIconFor: (projectId, platform, source) => portablePlatformSiteIconFor(projectId, platformAuthorityCtx(platform), source),
    projectMemoryFor: (projectId, platform, source) => portablePlatformProjectMemoryFor(projectId, platformAuthorityCtx(platform), source),
    mediaAvailable: async (projectId) => {
      if (!registryDb || !s3MediaBackend || !platformProvidersRaw) return false;
      try {
        const template = parseStoreTemplate(platformProvidersRaw);
        return await portableRootMediaAvailable(projectId, {
          database: registryDb,
          backend: s3MediaBackend,
          providers: (project) => providersFor(template, project),
        });
      } catch {
        return false;
      }
    },
    createMediaFetch: (projectId, origin, identity, sessionSecret, source) => hostMediaThrough(
      projectId,
      origin,
      identity,
      { fetch: (req) => serveMediaInternal(req, platformMediaRuntimeOf, { projectId, ...(source ? { source } : {}) }) },
      sessionSecret,
    ),
    createServiceCall: ({ project, origin, config, siteFetch, platform, identity, ctx }) => {
      const serviceIdentity = identity ?? {
        callbackCaller: () => Promise.resolve(null),
        delegate: () => Promise.reject(new IdentityError('INVALID_PASS')),
      };
      const hasInternal = Boolean(openInternalDatabase(project.id));
      const services = {
        secret: config.sessionSecret,
        technical: portableServiceTechnicalOf({
          projectId: project.id,
          origin,
          scheme,
          platform: () => platformConfigOf(),
          primary: () => registryDb,
          internal: openInternalDatabase,
        }),
        connections: platform.secrets ? connectionsOver(platform.secrets, project.id) : null,
        installations: hasInternal ? portableServiceInstallationsOf(openInternalDatabase, project.id) : null,
        fetch: siteFetch,
        runAction: null,
        composition: config.composition,
        defaults: config.defaultServices,
      };
      const managedServices = identity
        ? {
          ...services,
          management: portableServiceManagementOf({
            identity,
            projectId: project.id,
            host: services,
            scheme,
            platform: () => platformConfigOf(),
            database: () => registryDb,
            internal: openInternalDatabase,
            verifier: () => identityVerifierOf(identityConsumerEnv),
            ttlMs: () => identityConsumerConfigOf(identityConsumerEnv).ttlMs,
          }),
        }
        : services;
      return serviceCallFor(serviceIdentity, ctx, {
        projectId: project.id,
        origin,
        services: managedServices,
        clientIp: caddyClientIp,
      });
    },
  });

  const serviceHostRuntimeOf = (): IServiceHostRuntime => createPlatformServiceHostRuntime({
    platform: platformConfigOf(),
    internalSecret,
    sourcePolicies: platformSourcePoliciesOf(platformEnvOf()),
    contentSourcePolicy: contentSourcePolicyOf,
    internalDatabase: openInternalDatabase,
    scheme,
    clientIpHeader: VPS_CLIENT_IP_HEADER,
    serveService: (req, publisher, admit) => servePlatform(req, { publisherProjectId: publisher.id, admit }),
    serveReentry: (req, content) => servePlatform(req, undefined, content),
  });

  // API gateway env, config & CodeIo wiring.
  const apiEnvOf = (): IPortableApiEnv => ({
    PROVIDERS: apiProvidersRaw,
    PUBLISH_TARGETS: publishTargetsRaw,
    PLATFORM_CODE: platformCodeBase || undefined,
    PLATFORM: platformFetcher,
    PLATFORM_ORIGIN: `${scheme}://${projectsDomain || platformDomain || 'platform.internal'}`,
    PROJECTS_DOMAIN: projectsDomain || undefined,
    PLATFORM_DOMAIN: platformDomain || undefined,
    CABINET_PROJECT: currentCabinetProjectIdSync(),
    CABINET_ORIGIN: cabinetOrigin || undefined,
    OPERATOR_PERMISSION: env.OPERATOR_PERMISSION?.trim() || undefined,
    BUILDER_VERSION: env.BUILDER_VERSION?.trim() || '0.0.12',
    NPM_REGISTRY: env.NPM_REGISTRY?.trim() || undefined,
    ROOT_SOURCE_MODE: env.ROOT_SOURCE_MODE?.trim() || 'origin',
    IDENTITY_ISSUER: authOrigin || undefined,
    IDENTITY_INTERNAL_SECRET: internalSecret,
    ALLOWED_IPS: env.ALLOWED_IPS,
    SCREENSHOT_SERVICE_URL: env.SCREENSHOT_SERVICE_URL?.trim() || undefined,
    SCREENSHOT_SERVICE_TOKEN: env.SCREENSHOT_SERVICE_TOKEN?.trim() || undefined,
    CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN?.trim() || undefined,
    CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID?.trim() || undefined,
    LOADER: loader,
  });

  const apiProjectConfigOf = () => portableProjectConfigOf(apiEnvOf(), {
    registryDb,
    databaseGrant: vpsDatabaseGrant,
    clientIp: caddyClientIp,
  });

  const apiConfigOf = () => {
    const apiEnv = apiEnvOf();
    const builderUrl = env.BUILDER_URL?.trim();
    const builderVersion = env.BUILDER_VERSION?.trim() || '0.0.12';
    return portableApiConfigOf(apiEnv, {
      project: apiProjectConfigOf(),
      registryDb,
      allowHttpLocalIssuer: allowInsecure,
      builder: builderUrl
        ? {
          version: builderVersion,
          coordinator: () => new HttpBuildCoordinator({ baseUrl: builderUrl, fetchImpl: baseFetch }),
        }
        : null,
    });
  };

  const apiCodeIoConfigOf = () => {
    const apiEnv = apiEnvOf();
    const rawProject = apiProjectConfigOf();
    const configured = apiConfigOf();
    return portableApiCodeIoConfigOf({
      env: apiEnv,
      database: registryDb,
      configured,
      rawProjectProviders: rawProject.providers,
      verifier: identityVerifierOf(identityConsumerEnv),
      ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
    });
  };

  // Platform + API shared VPS host context exports.
  const platformExports = createVpsHostExports({
    storeFetch: () => fetchImpl,
    projectDatabase: openAppDatabase,
    secrets: platformSecretsOf,
    cabinetProjectId: currentCabinetProjectIdSync,
    callerOutbound: (req, props) => handlePlatformCallerOutbound(req, props, {
      platform: () => platformConfigOf(),
      internalSecret,
      scheme,
      clientIpHeader: VPS_CLIENT_IP_HEADER,
      serveInner: (forwarded, content) => servePlatform(forwarded, undefined, content),
      onError: (error) => IdentityHostAccess.failure(error),
    }),
    personalMemory: async (req, props) => {
      try {
        const rt = personalPlatformRuntimeOf(personalConfigOf());
        if (!rt) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return await portablePersonalMemoryFetch(
          req,
          (original) => identityConsumerOf(identityConsumerEnv).interactive(original),
          props,
          rt,
        );
      } catch (error) {
        return IdentityHostAccess.failure(error);
      }
    },
    platformControl: async (req, props) => {
      try {
        return await platformAuthorityFetch(req, platformControlAuthority(), props);
      } catch (error) {
        return IdentityHostAccess.failure(error);
      }
    },
    codeIo: (req, props) => codeIoFetch(req, () => rootCodeIoRuntime(apiCodeIoConfigOf(), props)),
    serviceInvocation: (req, props) => serviceInvocationFetch(req, identityConsumerEnv, platformCtx, props, serviceHostRuntimeOf()),
    serviceCallback: (req, props) => serviceCallbackFetch(req, identityConsumerEnv, platformCtx, props, serviceHostRuntimeOf()),
    resourceReadInvocation: (req, props) => handlePlatformResourceReadInvocation(req, props, {
      resourceReadConfig: resourceReadConfigOf,
      contentFetch: () => fetchImpl,
      onError: (error) => IdentityHostAccess.failure(error),
    }),
    previewRead: (req, props) => handlePlatformPreviewRead(req, props, {
      previewReadConfig: previewReadConfigOf,
      contentFetch: () => fetchImpl,
      onError: (error) => IdentityHostAccess.failure(error),
    }),
  });
  platformCtx = createVpsHostContext(platformExports, runtime.waitUntil);

  // Wire Auth Service (auth.<PLATFORM_DOMAIN>).
  const authEnv: IPortableIdentityEnv = {
    ALLOWED_IPS: env.ALLOWED_IPS,
    IDENTITY_ISSUER: authOrigin || undefined,
    IDENTITY_AUDIENCE: env.IDENTITY_AUDIENCE?.trim() || 'mosetta',
    IDENTITY_SIGNING_KEYS: env.IDENTITY_SIGNING_KEYS,
    IDENTITY_ACTIVE_KID: env.IDENTITY_ACTIVE_KID,
    IDENTITY_INTERNAL_SECRET: internalSecret,
    AUTHORIZATION_TTL_MS: env.AUTHORIZATION_TTL_MS,
    INVITATION_TTL_SECONDS: env.INVITATION_TTL_SECONDS,
    PROJECT_AUTHORIZATION: platformFetcher,
    PROJECT_AUTHORIZATION_ORIGIN: `${scheme}://${projectsDomain || platformDomain || 'platform.internal'}`,
    OIDC_ISSUER: env.OIDC_ISSUER?.trim() || (devIdp ? devIdp.issuer : undefined),
    OIDC_CLIENT_ID: env.OIDC_CLIENT_ID?.trim() || (devIdp ? 'mosetta-local' : undefined),
    OIDC_CLIENT_SECRET: env.OIDC_CLIENT_SECRET?.trim() || (devIdp ? 'mosetta-local-secret' : undefined),
    OIDC_CLIENT_AUTH: env.OIDC_CLIENT_AUTH,
    OIDC_IDENTITY_ADAPTER: env.OIDC_IDENTITY_ADAPTER ?? 'none',
    WORKOS_API_KEY: env.WORKOS_API_KEY,
    CABINET_ORIGIN: cabinetOrigin || undefined,
    LONG_SESSION_SUBJECTS: env.LONG_SESSION_SUBJECTS,
  };

  const oidcFetchImpl: typeof fetch = devIdp
    ? (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(`${devIdp.issuer}/`) || url === devIdp.issuer) {
        return devIdp.fetch(new Request(input, init));
      }
      return fetchImpl(input, init);
    }
    : fetchImpl;

  let browserSessionStore: SqlBrowserSessionStore | null = null;
  handleAuthRequest = async (request: Request): Promise<Response> => {
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith('/internal/')) {
      const closed = closedTo(request, identityAddressListOf(authEnv), caddyClientIp);
      if (closed) return closed;
    }
    try {
      const config = identityConfigOf(authEnv, registryDb);
      const identityRuntime = createIdentityRuntime(config);
      browserSessionStore ??= new SqlBrowserSessionStore(
        config.db,
        () => createIdentityRuntime(identityConfigOf(authEnv, registryDb)),
        () => identityRuntime.devices.originOf(),
        { nowMs: runtime.now },
      );
      const sessions = browserSessionStore;
      const server = new AuthServiceHttp({
        origin: identityRuntime.devices.originOf(),
        internalSecret: identityInternalSecretOf(authEnv),
        runtime: () => identityRuntime,
        sessions: () => sessions,
        invitations: (token) => createInvitationRuntime(config, token, identityInvitationTtlOf(authEnv)),
        signInConfig: (current) => {
          if (!authEnv.OIDC_ISSUER || !authEnv.OIDC_CLIENT_ID || !authEnv.OIDC_CLIENT_SECRET) {
            throw new IdentityError('INVALID_CONFIG');
          }
          return createSignInConfig(config, current, {
            issuer: authEnv.OIDC_ISSUER,
            clientId: authEnv.OIDC_CLIENT_ID,
            clientSecret: authEnv.OIDC_CLIENT_SECRET,
            clientAuthentication: authEnv.OIDC_CLIENT_AUTH,
            identityAdapter: authEnv.OIDC_IDENTITY_ADAPTER,
            workosApiKey: authEnv.WORKOS_API_KEY,
            cabinetOrigin: authEnv.CABINET_ORIGIN,
            sessions,
            fetchImpl: oidcFetchImpl,
            longSessionSubjects: authEnv.LONG_SESSION_SUBJECTS,
          });
        },
        clientIp: caddyClientIp,
      });
      return await server.handle(request);
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return Response.json(
        { error: { code: failure.code, message: failure.message } },
        { status: failure.status, headers: { 'cache-control': 'no-store' } },
      );
    }
  };

  // Wire API Gateway (api.<PLATFORM_DOMAIN>).
  handleApiRequest = async (request: Request): Promise<Response> => {
    await resolveCabinetProjectId();
    const apiEnv = apiEnvOf();
    return serveApiGateway(request, {
      env: apiEnv,
      ctx: platformCtx,
      clientIp: caddyClientIp,
      clientIpHeader: VPS_CLIENT_IP_HEADER,
      scheme,
      identityDiscovery: (req) => apiIdentityDiscovery(req, apiIdentitySettingsOf(apiEnv, { allowHttpLocal: allowInsecure }).issuer),
      migrationTarget: () => portableApiMigrationTargetOf(apiEnv, registryRpc ? () => registryRpc : null),
      createIdentity: (req, domain) => new IdentityApiAccess(req, identityConsumerEnv, { projectsDomain: domain }),
      readyOf: () => createApiReady(apiConfigOf(), apiCodeIoConfigOf, latestEditorContent),
      mcpPath: MCP_PATH,
      serveMcp: (req, ready, identity, eventCtx) => {
        const { sites, editorContent } = ready;
        if (!sites || !editorContent) {
          return Promise.resolve(new Response('mosetta API: sites reach is not configured', { status: 503 }));
        }
        return serveMcp(req, {
          name: 'mosetta',
          version: '0.1.0',
          instructions: `${SERVER_INSTRUCTIONS}\n\n${CODE_INSTRUCTIONS}\n\n${MEMORY_INSTRUCTIONS}`,
          authenticate: () => identity.person(),
          tools: (caller, toolReq) => {
            const reachOpts = { clientIp: caddyClientIp, clientIpHeader: VPS_CLIENT_IP_HEADER, scheme };
            const site = createApiSiteReach(sites, editorContent, toolReq, identity, reachOpts);
            return [
              ...contentTools(site, caller, {}),
              ...codeTools(createApiCodeReach(ready, sites, site, eventCtx, identity, new URL(toolReq.url).origin, reachOpts), caller),
              ...memoryTools(siteCaller(site, caller, {}), site.contentModule),
            ];
          },
        });
      },
    });
  };

  // Wire Shared Platform (*.<PROJECTS_DOMAIN> + internal /internal/* endpoints).
  handlePlatformRequest = async (request: Request): Promise<Response> => {
    await resolveCabinetProjectId();
    const pEnv = platformEnvOf();
    return servePlatformRequest(request, {
      internalSecret: platformInternalSecretOf(pEnv),
      allowedIps: platformAddressListOf(pEnv),
      previewKey: platformPreviewKeyOf(pEnv),
      clientIp: caddyClientIp,
      projectAuthorizationSource,
      previewReadConfig: previewReadConfigOf,
      contentFetch: () => fetchImpl,
      internalHttp: platformInternalHttp,
      serveProject: (req) => servePlatform(req),
      onError: (error) => IdentityHostAccess.failure(error),
    });
  };

  // Wire Cabinet / Front-door (platform.<PLATFORM_DOMAIN> and bare <PLATFORM_DOMAIN>).
  let cabinetCtx: IHostContext;
  const serveCabinet = async (request: Request, contentSource?: IRootSourceAdmission): Promise<Response> => {
    const cabinetId = await resolveCabinetProjectId();
    const cabinetSite = normalizeHostname(env.CABINET_SITE, projectsDomain ? `cabinet.${projectsDomain}` : '');
    const landingSite = normalizeHostname(env.LANDING_SITE, projectsDomain ? `landing.${projectsDomain}` : '');
    const cabinetEnv: IPortableProjectEnv = {
      ALLOWED_IPS: env.ALLOWED_IPS,
      PROJECT_ID: cabinetId,
      CABINET_PROJECT: cabinetId,
      CABINET_ORIGIN: cabinetOrigin || undefined,
      CABINET_SITE: cabinetSite || undefined,
      FRONT_HOST: platformDomain || undefined,
      LANDING_SITE: landingSite || undefined,
      TEMPLATE_PROJECT: templateData.templateSubdomain,
      NEWCOMER_PROJECT_LIMIT: String(templateData.newcomerLimit),
      PLATFORM: platformFetcher,
      PLATFORM_ORIGIN: `${scheme}://${projectsDomain || platformDomain || 'platform.internal'}`,
      PLATFORM_PROVIDERS: platformProvidersRaw,
      PROJECTS_DOMAIN: projectsDomain || undefined,
      PLATFORM_DOMAIN: platformDomain || undefined,
      PUBLIC_ORIGIN: cabinetOrigin || undefined,
      AUTH_ORIGIN: authOrigin || undefined,
      IDENTITY_ISSUER: authOrigin || undefined,
      IDENTITY_INTERNAL_SECRET: internalSecret,
      ROOT_SOURCE_POLICIES: platformSourcePoliciesOf(platformEnvOf()),
      SESSION_SECRET: env.PREVIEW_SIGNING_KEY?.trim() || env.COOKIE_SIGNING_KEY?.trim() || undefined,
      SECRETS_KEY: env.SECRETS_KEY,
      EDIT_PAGES: env.EDIT_PAGES,
      LOADER: loader,
    };

    const closed = closedTo(request, cabinetEnv.ALLOWED_IPS, caddyClientIp);
    if (closed) return closed;

    return serveDedicatedProject(request, {
      env: cabinetEnv,
      ctx: cabinetCtx,
      contentSource,
      config: () => portableProjectConfigOf(cabinetEnv, {
        registryDb,
        databaseGrant: vpsDatabaseGrant,
        clientIp: caddyClientIp,
      }),
      runner: (config) => cabinetRunnerCache.get(config),
      identityDiscovery: (req) => hostIdentityDiscoveryFor(req, authOrigin, allowInsecure),
      createIdentity: (req, config) => authOrigin
        ? new IdentityHostAccess(req, config.projectId ?? 'site', identityConsumerEnv, { editPages: config.editPages })
        : null,
      createMediaFetch: (projectId, origin, identity, authority, sessionSecret, source) => hostMediaThrough(
        projectId,
        origin,
        identity,
        authority,
        sessionSecret,
        source,
      ),
      onError: (error) => IdentityHostAccess.failure(error),
    });
  };

  cabinetCtx = createVpsHostContext(
    createVpsHostExports({
      ...platformExports,
      storeFetch: () => fetchImpl,
      projectDatabase: openAppDatabase,
      secrets: platformSecretsOf,
      cabinetProjectId: currentCabinetProjectIdSync,
      callerOutbound: (req, props) => handleHostCallerOutbound(
        req,
        props,
        (forwarded, content) => serveCabinet(forwarded, content),
        { clientIpHeader: VPS_CLIENT_IP_HEADER, onError: (error) => IdentityHostAccess.failure(error) },
      ),
      personalMemory: async (req, props) => {
        try {
          const rt = personalPlatformRuntimeOf(personalConfigOf());
          if (!rt) throw new IdentityError('IDENTITY_UNAVAILABLE');
          return await portablePersonalMemoryFetch(
            req,
            (original) => identityConsumerOf(identityConsumerEnv).interactive(original),
            props,
            rt,
          );
        } catch (error) {
          return IdentityHostAccess.failure(error);
        }
      },
      platformControl: async (req, props) => {
        try {
          return await platformAuthorityFetch(req, platformControlAuthority(), props);
        } catch (error) {
          return IdentityHostAccess.failure(error);
        }
      },
      resourceReadInvocation: (req, props) => handlePlatformResourceReadInvocation(req, props, {
        resourceReadConfig: resourceReadConfigOf,
        contentFetch: () => fetchImpl,
        onError: (error) => IdentityHostAccess.failure(error),
      }),
      previewRead: (req, props) => handlePlatformPreviewRead(req, props, {
        previewReadConfig: previewReadConfigOf,
        contentFetch: () => fetchImpl,
        onError: (error) => IdentityHostAccess.failure(error),
      }),
    }),
    runtime.waitUntil,
  );

  const normalizeExternalProto = (request: Request): Request => {
    const url = new URL(request.url);
    if (LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return request;
    const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const targetProto = forwardedProto === 'https' || (forwardedProto !== 'http' && scheme === 'https') ? 'https:' : url.protocol;
    if (url.protocol === targetProto) return request;
    url.protocol = targetProto;
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    return new Request(url.toString(), {
      method: request.method,
      headers: request.headers,
      ...(hasBody ? { body: request.body } : {}),
    });
  };

  const handler = async (rawRequest: Request): Promise<Response> => {
    const request = normalizeExternalProto(rawRequest);
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === VPS_HEALTH_PATH) {
      return Response.json(
        { ok: true, mode: 'vps', devIdp: devIdpEnabled },
        { status: 200, headers: { 'cache-control': 'no-store' } },
      );
    }

    if (url.pathname === VPS_CAPABILITY_PATH) {
      if (!isLoopbackCapabilityRequest(request, url)) {
        return Response.json(
          { error: 'Capability endpoint is restricted to loopback' },
          { status: 403, headers: { 'cache-control': 'no-store' } },
        );
      }
      return loader.handleCapabilityRequest(request);
    }

    const host = url.hostname.toLowerCase();

    if (idpHost && host === idpHost) {
      if (!devIdpEnabled || !devIdp) {
        return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
      }
      return devIdp.fetch(request);
    }

    if (authHost && host === authHost) {
      return handleAuthRequest(request);
    }

    if (apiHost && host === apiHost) {
      return handleApiRequest(request);
    }

    if ((cabinetHost && host === cabinetHost) || (platformDomain && host === platformDomain)) {
      return serveCabinet(request);
    }

    if (projectsDomain && (host === projectsDomain || host.endsWith(`.${projectsDomain}`))) {
      return handlePlatformRequest(request);
    }

    return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  };

  dispatchInternal = handler;

  return Object.assign(handler, {
    loader,
    devIdp,
    internalFetch: internalLoopbackFetch,
    dispose: () => loader.dispose(),
  });
}
