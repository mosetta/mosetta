import type { TRuntimeContextPolicy } from '../../types/runtimeTypes';
import { hostResourceMetadata, isHostResourceMetadata } from '@mosetta/auth-service';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { IS3Credentials } from '@mosetta/stores';
import type {
  INativeDatabaseBinding,
  INativeQueryResult,
  INativeSecretsBinding,
  INativeWorkerEnv,
} from '../sqlAdapter';

export interface INativeDynamicModuleInput {
  readonly kind: 'esm' | 'wasm';
  readonly source?: string;
  readonly bytes_base64?: string;
}

export interface INativeLoaderEvalOptions {
  /** Local callback only. Never passed to the guest or retained with the module. */
  readonly onTelemetry?: (events: readonly unknown[]) => void | Promise<void>;
  readonly contextPolicy?: TRuntimeContextPolicy;
  readonly workerName: string;
  readonly entry: string;
  readonly modules: Record<string, INativeDynamicModuleInput> | null;
  readonly staticEnvJson?: string | null;
  readonly propsJson?: string | null;
  readonly projectId?: string | null;
  readonly dbNamespace?: string | null;
  readonly dbReadOnly?: boolean;
  readonly ownerProjectId?: string;
  readonly allowOutboundFetch?: boolean;
}

export interface INativeLoaderBinding {
  readonly supportsContextPolicy?: boolean;
  eval(
    opts: INativeLoaderEvalOptions,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response | { readonly cacheMiss: true }>;
}

export interface INativeMultiDbBinding extends INativeDatabaseBinding {
  open(namespace: string): INativeDatabaseBinding;
}

export interface INativeRealEnv extends INativeWorkerEnv {
  readonly DATABASE: INativeMultiDbBinding;
  readonly LOADER?: INativeLoaderBinding;
}

export interface INativeRealConfig {
  readonly scheme: 'http' | 'https';
  readonly allowInsecure: boolean;
  readonly platformDomain: string;
  readonly projectsDomain: string;
  readonly authHost: string;
  readonly apiHost: string;
  readonly cabinetHost: string;
  readonly authOrigin: string;
  readonly apiOrigin: string;
  readonly cabinetOrigin: string;
  readonly codeOrigin: string;
  readonly cdnOrigin: string;
  readonly s3PublicOrigin: string;
  readonly codeBucket: string;
  readonly codePrivateBucket: string;
  readonly cdnBucket: string;
  readonly projectsBucket: string;
  readonly internalSecret?: string;
  readonly secretsKey?: string;
  readonly s3Credentials: IS3Credentials | null;
  readonly s3Region: string;
  readonly raw: Readonly<Record<string, string | undefined>>;
}

const CONFIG_SECRET_KEYS = [
  'PUBLIC_SCHEME', 'ALLOW_INSECURE_ENDPOINTS', 'PLATFORM_DOMAIN', 'PROJECTS_DOMAIN',
  'IDENTITY_ISSUER', 'AUTH_ORIGIN', 'API_ORIGIN', 'CABINET_ORIGIN', 'PLATFORM_ORIGIN',
  'CODE_PUBLIC_ORIGIN', 'CODE_ORIGIN', 'CDN_PUBLIC_ORIGIN', 'S3_PUBLIC_ENDPOINT', 'S3_PUBLIC_ORIGIN',
  'S3_BUCKET_CODE', 'S3_BUCKET_CODE_PRIVATE', 'S3_BUCKET_CDN', 'S3_BUCKET_PROJECTS',
  'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_REGION', 'S3_INTERNAL_ENDPOINT',
  'IDENTITY_INTERNAL_SECRET', 'PLATFORM_INTERNAL_SECRET', 'SECRETS_KEY', 'SECRETS_KEK',
  'IDENTITY_AUDIENCE', 'IDENTITY_SIGNING_KEYS', 'IDENTITY_ACTIVE_KID', 'AUTHORIZATION_TTL_MS',
  'INVITATION_TTL_SECONDS', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET',
  'OIDC_CLIENT_AUTH', 'OIDC_IDENTITY_ADAPTER', 'OIDC_SIGN_IN_ALLOWLIST', 'WORKOS_API_KEY',
  'LONG_SESSION_SUBJECTS', 'E2E_SIGN_IN_SECRET', 'E2E_SIGN_IN_ALLOWLIST', 'ALLOWED_IPS',
  'CABINET_PROJECT', 'CABINET_SITE', 'LANDING_SITE', 'EDIT_PAGES', 'PREVIEW_SIGNING_KEY',
  'COOKIE_SIGNING_KEY', 'NEWCOMER_PROJECT_LIMIT', 'ROOT_SOURCE_MODE', 'ROOT_PROJECT_TEMPLATE',
  'DEFAULT_SERVICES', 'PLATFORM_PROVIDERS', 'API_PROVIDERS', 'PUBLISH_TARGETS',
  'OPERATOR_PERMISSION', 'BUILDER_URL', 'MOSETTA_BUILDER_TOKEN', 'BUILDER_VERSION',
  'NPM_REGISTRY', 'PALETTE_FRAMEWORK_VERSION', 'SOURCE_MAP_TOKEN',
  'TELEMETRY_INGEST_URL', 'TELEMETRY_INGEST_SECRET', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY',
  'SCREENSHOT_SERVICE_URL', 'SCREENSHOT_SERVICE_TOKEN', 'MOSETTA_NODE_ID', 'VPS_NODE_ID',
] as const;

export function optStr(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function strOr(value: string | undefined, fallback: string): string {
  return optStr(value) ?? fallback;
}

export function normalizeOrigin(raw: string | undefined, fallback: string): string {
  return strOr(raw, fallback).replace(/\/+$/, '');
}

export function normalizeHostname(raw: string | undefined, fallback: string): string {
  const value = optStr(raw);
  if (!value) return fallback;
  if (/^https?:\/\//i.test(value)) {
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      // fallback: malformed URL uses default hostname
      return fallback;
    }
  }
  return value.replace(/\/+$/, '').toLowerCase();
}

export async function loadNativeRealConfig(secrets: INativeSecretsBinding): Promise<INativeRealConfig> {
  const values = await Promise.all(CONFIG_SECRET_KEYS.map((key) => secrets.get(key)));
  // Match the native deployment default even on standalone hosts without EDIT_PAGES.
  const raw: Record<string, string | undefined> = { EDIT_PAGES: '/workbench' };
  for (let i = 0; i < CONFIG_SECRET_KEYS.length; i += 1) {
    const val = values[i]?.trim();
    if (val) raw[CONFIG_SECRET_KEYS[i]] = val;
  }

  const platformDomain = strOr(raw.PLATFORM_DOMAIN, 'mosetta.link').toLowerCase();
  const projectsDomain = strOr(raw.PROJECTS_DOMAIN, platformDomain).toLowerCase();
  const scheme: 'http' | 'https' = raw.PUBLIC_SCHEME === 'http' ? 'http' : 'https';
  const allowInsecure = raw.ALLOW_INSECURE_ENDPOINTS === '1' || scheme === 'http';
  const authHost = `auth.${platformDomain}`;
  const apiHost = `api.${platformDomain}`;
  const cabinetHost = `platform.${platformDomain}`;
  const accessKeyId = optStr(raw.S3_ACCESS_KEY_ID);
  const secretAccessKey = optStr(raw.S3_SECRET_ACCESS_KEY);

  return {
    scheme,
    allowInsecure,
    platformDomain,
    projectsDomain,
    authHost,
    apiHost,
    cabinetHost,
    authOrigin: normalizeOrigin(raw.IDENTITY_ISSUER ?? raw.AUTH_ORIGIN, `${scheme}://${authHost}`),
    apiOrigin: normalizeOrigin(raw.API_ORIGIN, `${scheme}://${apiHost}`),
    cabinetOrigin: normalizeOrigin(raw.CABINET_ORIGIN ?? raw.PLATFORM_ORIGIN, `${scheme}://${cabinetHost}`),
    codeOrigin: normalizeOrigin(raw.CODE_PUBLIC_ORIGIN ?? raw.CODE_ORIGIN, `${scheme}://code.${platformDomain}`),
    cdnOrigin: normalizeOrigin(raw.CDN_PUBLIC_ORIGIN, `${scheme}://cdn.${platformDomain}`),
    s3PublicOrigin: normalizeOrigin(raw.S3_PUBLIC_ENDPOINT ?? raw.S3_PUBLIC_ORIGIN, `${scheme}://s3.${platformDomain}`),
    codeBucket: strOr(raw.S3_BUCKET_CODE, 'code'),
    codePrivateBucket: strOr(raw.S3_BUCKET_CODE_PRIVATE, 'code-private'),
    cdnBucket: strOr(raw.S3_BUCKET_CDN, 'cdn'),
    projectsBucket: strOr(raw.S3_BUCKET_PROJECTS, 'projects'),
    internalSecret: optStr(raw.IDENTITY_INTERNAL_SECRET) ?? optStr(raw.PLATFORM_INTERNAL_SECRET),
    secretsKey: optStr(raw.SECRETS_KEY) ?? optStr(raw.SECRETS_KEK),
    s3Credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : null,
    s3Region: strOr(raw.S3_REGION, 'auto'),
    raw,
  };
}

export function createIdentityConsumerEnv(
  cfg: INativeRealConfig,
  authFetcher: IHttpFetcher,
): IIdentityConsumerEnv {
  return {
    IDENTITY_ISSUER: optStr(cfg.authOrigin),
    IDENTITY_AUDIENCE: strOr(cfg.raw.IDENTITY_AUDIENCE, 'mosetta'),
    AUTHORIZATION_TTL_MS: cfg.raw.AUTHORIZATION_TTL_MS,
    IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
    IDENTITY_AUTHORITY: authFetcher,
  };
}

function adaptQueryResult(res: INativeQueryResult): IDatabaseQuery {
  const rows = Array.isArray(res.rows) ? res.rows : [];
  const changes = Number(res.changes ?? 0);
  return {
    columns: Array.isArray(res.columns) ? res.columns : [],
    rows,
    changes,
    lastRowId: Number(res.lastRowId ?? 0),
    rowsRead: rows.length,
    rowsWritten: changes,
  };
}

export function createNativeDatabaseRpc(db: INativeDatabaseBinding): IDatabaseRpc {
  return {
    async query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
      return adaptQueryResult(await db.query(sql, params));
    },
    async batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
      const results = await db.batch(statements);
      return results.map(adaptQueryResult);
    },
    async migrate(migrations: readonly IMigration[]): Promise<string[]> {
      return [...(await db.migrate(migrations))];
    },
  };
}

export function nativeClientIp(request: Request): string {
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  return '127.0.0.1';
}

export function nativeIdentityDiscoveryFor(
  request: Request,
  issuerRaw: string | undefined,
  allowHttpLocal: boolean,
): Response | null {
  if (!isHostResourceMetadata(request)) return null;
  const raw = strOr(issuerRaw, '');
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
    // fallback: invalid issuer leaves discovery null
  }
  return hostResourceMetadata(request, issuer);
}
