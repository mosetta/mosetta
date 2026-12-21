import type { INatsWebSocketLike } from '@mosetta/cluster-nats';
import type { IRateLimiter } from '@mosetta/host-platform/host';
import type { IRootProjectTemplateData } from '@mosetta/host-platform/wiring';
import type { IResponseCache, IWorkerLoader } from '@mosetta/server/types';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IS3Credentials } from '@mosetta/stores';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IDevIdp } from './devIdp';
import type { IVpsEmbeddedSql } from './vpsEmbeddedSql';

export const VPS_HEALTH_PATH = '/__mosetta_vps_health__';

/** Standard VPS / local-docker environment contract shared with `deploy/vps` and `deploy/local`. */
export interface IVpsEnv {
  readonly PLATFORM_DOMAIN?: string;
  readonly PROJECTS_DOMAIN?: string;
  readonly SQLD_URL?: string;
  /** Optional primary sqld Hrana URL for strongly-consistent auth/control-plane queries on replica workers. */
  readonly SQLD_PRIMARY_URL?: string;
  readonly SQLD_NAMESPACE_URL?: string;
  readonly SQLD_AUTH_TOKEN?: string;
  readonly SQLD_ADMIN_URL?: string;
  readonly SQLD_ADMIN_AUTH_TOKEN?: string;
  readonly SQLD_NAMESPACE_MODE?: 'header' | 'subdomain' | 'path';
  readonly SQLD_SHARDS?: string;
  readonly MOSETTA_CLUSTER_ROLE?: 'primary' | 'worker';
  readonly MOSETTA_CLUSTER_TOKEN?: string;
  readonly MOSETTA_CLUSTER_URL?: string;
  readonly NATS_URL?: string;
  readonly NATS_AUTH_TOKEN?: string;
  readonly VPS_NODE_ID?: string;
  readonly S3_INTERNAL_ENDPOINT?: string;
  readonly S3_PUBLIC_ENDPOINT?: string;
  readonly S3_ACCESS_KEY_ID?: string;
  readonly S3_SECRET_ACCESS_KEY?: string;
  readonly S3_PUBLIC_READ_ACCESS_KEY_ID?: string;
  readonly S3_PUBLIC_READ_SECRET_ACCESS_KEY?: string;
  readonly S3_PUBLIC_READ_GARAGE_DERIVE?: string;
  readonly S3_MUTABLE_OBJECTS_SQL?: string;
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
  readonly E2E_SIGN_IN_SECRET?: string;
  readonly E2E_SIGN_IN_ALLOWLIST?: string;
  readonly PREVIEW_SIGNING_KEY?: string;
  readonly COOKIE_SIGNING_KEY?: string;
  readonly OIDC_ISSUER?: string;
  readonly OIDC_CLIENT_ID?: string;
  readonly OIDC_CLIENT_SECRET?: string;
  readonly OIDC_CLIENT_AUTH?: 'client_secret_post' | 'client_secret_basic';
  readonly OIDC_IDENTITY_ADAPTER?: 'none' | 'workos';
  readonly OIDC_SIGN_IN_ALLOWLIST?: string;
  readonly WORKOS_API_KEY?: string;
  readonly DEV_IDP_ENABLED?: string;
  readonly NEWCOMER_PROJECT_LIMIT?: string;
  readonly DEV_IDP_ORIGIN?: string;
  readonly DEV_IDP_PRIVATE_JWK?: string;
  readonly BUILDER_URL?: string;
  readonly MOSETTA_BUILDER_TOKEN?: string;
  readonly PALETTE_FRAMEWORK_VERSION?: string;
  readonly BUILDER_VERSION?: string;
  readonly EDGE_HTML_CACHE_DIR?: string;
  readonly EDGE_HTML_CACHE_MAX_MB?: string;
  readonly VPS_SUPERVISOR_TOKEN?: string;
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
  readonly SOURCE_MAP_TOKEN?: string;
  readonly CLOUDFLARE_API_TOKEN?: string;
  readonly CLOUDFLARE_ACCOUNT_ID?: string;
  readonly PUBLIC_SCHEME?: 'http' | 'https';
  readonly ALLOW_INSECURE_ENDPOINTS?: string;
}

export interface IVpsNamespaceDatabasePool {
  rpcFor(projectId: string): IDatabaseRpc;
  ensureRpcFor?(projectId: string): Promise<IDatabaseRpc>;
  deleteNamespace?(projectId: string): Promise<void>;
}

/** The VPS host owns the injected loader and releases it on shutdown. */
export interface IVpsWorkerLoader extends IWorkerLoader {
  /** Set once by the trusted host. Serves public assets and applies the outbound network policy. */
  setPublicFetch?(transport: (request: Request) => Promise<Response>): void;
  dispose(): void | Promise<void>;
}

/** Host-owned loader and optional overrides for a VPS installation. */
export interface IVpsRuntime<TLoader extends IVpsWorkerLoader = IVpsWorkerLoader> {
  readonly loader: TLoader;
  /** Public network transport for guests, distinct from the host's internal fetch implementation. */
  readonly publicFetch?: (request: Request) => Promise<Response>;
  /** Supplied and closed by the Node host after all SQL requests drain. */
  readonly embeddedSql?: IVpsEmbeddedSql;
  readonly registryDb?: ISqlDatabase;
  readonly registryRpc?: IDatabaseRpc;
  readonly appDbPool?: IVpsNamespaceDatabasePool;
  readonly internalDbPool?: IVpsNamespaceDatabasePool;
  readonly rateLimiter?: IRateLimiter;
  readonly responseCache?: IResponseCache | null;
  readonly natsWebSocketFactory?: (url: string) => INatsWebSocketLike;
  readonly fetchImpl?: typeof fetch;
  readonly waitUntil?: (work: Promise<unknown>) => void;
  readonly now?: () => number;
}

export type TVpsMainHandler<TLoader extends IVpsWorkerLoader = IVpsWorkerLoader> = ((request: Request) => Promise<Response>) & {
  readonly loader: TLoader;
  readonly devIdp: IDevIdp | null;
  readonly internalFetch: typeof fetch;
  /** Only the private cluster listener may route requests here. */
  readonly clusterFetch: (request: Request) => Promise<Response>;
  dispose(): ReturnType<TLoader['dispose']>;
};

/** Pre-resolved VPS configuration parsed once from `IVpsEnv`. */
export interface IVpsResolvedConfig {
  readonly env: IVpsEnv;
  readonly platformDomain: string;
  readonly projectsDomain: string;
  readonly scheme: 'http' | 'https';
  readonly allowInsecure: boolean;
  readonly devIdpEnabled: boolean;
  readonly authHost: string;
  readonly apiHost: string;
  readonly idpHost: string;
  readonly cabinetHost: string;
  readonly authOrigin: string;
  readonly apiOrigin: string;
  readonly cabinetOrigin: string;
  readonly devIdpOrigin: string;
  readonly internalSecret: string | undefined;
  readonly s3InternalEndpoint: string;
  readonly s3PublicEndpoint: string;
  readonly s3ProviderEndpoint: string;
  readonly s3InternalVirtualOrigin: string;
  readonly s3Credentials: IS3Credentials | null;
  readonly s3PublicReadCredentials: IS3Credentials | null;
  readonly s3Region: string;
  readonly projectsBucket: string;
  readonly codeBucket: string;
  readonly codePrivateBucket: string;
  readonly cdnBucket: string;
  readonly garageWebEndpoint: string;
  readonly garageWebDomain: string;
  readonly codeOrigin: string;
  readonly cdnOrigin: string;
  readonly mediaCdnOrigin: string;
  readonly platformCodeBase: string;
  readonly templateData: IRootProjectTemplateData;
}
