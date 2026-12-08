import { VpsConfigError } from './errors';
import { hostResourceMetadata, isHostResourceMetadata } from '@mosetta/auth-service';
import type { IRootProjectTemplateData } from '@mosetta/host-platform/wiring';
import type { IS3Credentials } from '@mosetta/stores';
import { VPS_HEALTH_PATH } from './vpsTypes';
import type {
  IVpsEnv,
  IVpsNamespaceDatabasePool,
  IVpsResolvedConfig,
  IVpsRuntime,
  TVpsMainHandler,
} from './vpsTypes';

export { VPS_HEALTH_PATH };
export type {
  IVpsEnv,
  IVpsNamespaceDatabasePool,
  IVpsResolvedConfig,
  IVpsRuntime,
  TVpsMainHandler,
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Returns trimmed non-empty string or `undefined`. */
export function optStr(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Returns trimmed non-empty string or `fallback`. */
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
      // fallback: unparseable URL falls back to default hostname
      return fallback;
    }
  }
  return value.replace(/\/+$/, '').toLowerCase();
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = optStr(raw);
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return true;
  const trimmed = address.trim().toLowerCase();
  return trimmed === '127.0.0.1' || trimmed === '::1' || trimmed === '::ffff:127.0.0.1';
}

export function isLoopbackCapabilityRequest(request: Request, url: URL): boolean {
  if (!isLoopbackHost(url.hostname)) return false;
  const realIp = request.headers.get('x-real-ip');
  if (realIp && !isLoopbackAddress(realIp)) return false;
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded && !isLoopbackAddress(forwarded.split(',')[0])) return false;
  return true;
}

export function hostIdentityDiscoveryFor(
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
    // fallback: incomplete or invalid issuer leaves discovery issuer null
  }
  return hostResourceMetadata(request, issuer);
}

function s3CredentialsOf(id: string | undefined, secret: string | undefined): IS3Credentials | null {
  const accessKeyId = optStr(id);
  const secretAccessKey = optStr(secret);
  return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : null;
}

function publicReaderOf(env: IVpsEnv): IS3Credentials | null {
  const publicReader = s3CredentialsOf(env.S3_PUBLIC_READ_ACCESS_KEY_ID, env.S3_PUBLIC_READ_SECRET_ACCESS_KEY);
  if (!publicReader && (optStr(env.S3_PUBLIC_READ_ACCESS_KEY_ID) || optStr(env.S3_PUBLIC_READ_SECRET_ACCESS_KEY))) {
    throw new VpsConfigError('Public S3 reads require both reader credentials');
  }
  if (publicReader?.accessKeyId && publicReader.accessKeyId === optStr(env.S3_ACCESS_KEY_ID)) {
    throw new VpsConfigError('Public S3 reads require a separate read-only identity');
  }
  return publicReader;
}

function s3ProviderEndpointOf(internalEndpoint: string): string {
  // AWS SigV4 signs the Host header, never the scheme. Using an https:// virtual origin for
  // container-internal http:// S3 sidecars satisfies HTTPS source policies while internalLoopbackFetch
  // rewrites only the scheme back to http:// before reaching the private sidecar network.
  return internalEndpoint.startsWith('http://')
    ? `https://${internalEndpoint.slice('http://'.length)}`
    : internalEndpoint;
}

function resolveRootProjectTemplate(
  raw: string | IRootProjectTemplateData | undefined,
  devIdpEnabled: boolean,
  newcomerLimitEnv?: string,
): IRootProjectTemplateData {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    return JSON.parse(raw) as IRootProjectTemplateData;
  }
  const parsedLimit = newcomerLimitEnv?.trim() ? Number(newcomerLimitEnv.trim()) : Number.NaN;
  const newcomerLimit = Number.isSafeInteger(parsedLimit) && parsedLimit >= 0 ? parsedLimit : (devIdpEnabled ? 10 : 1);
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
    newcomerLimit,
  };
}

function hostWithScheme(scheme: 'http' | 'https', host: string): string {
  return host ? `${scheme}://${host}` : '';
}

function prefixHost(prefix: string, domain: string): string {
  return domain ? `${prefix}.${domain}` : '';
}

function resolveDomains(env: IVpsEnv): Pick<
  IVpsResolvedConfig,
  | 'platformDomain'
  | 'projectsDomain'
  | 'scheme'
  | 'allowInsecure'
  | 'devIdpEnabled'
  | 'authHost'
  | 'apiHost'
  | 'idpHost'
  | 'cabinetHost'
  | 'authOrigin'
  | 'apiOrigin'
  | 'cabinetOrigin'
  | 'devIdpOrigin'
> {
  const platformDomain = strOr(env.PLATFORM_DOMAIN, '').toLowerCase();
  const projectsDomain = strOr(env.PROJECTS_DOMAIN, '').toLowerCase();
  const scheme: 'http' | 'https' = env.PUBLIC_SCHEME === 'http' ? 'http' : 'https';
  const devIdpEnabled = env.DEV_IDP_ENABLED === '1';

  const authHost = prefixHost('auth', platformDomain);
  const apiHost = prefixHost('api', platformDomain);
  const idpHost = prefixHost('idp', platformDomain);
  const cabinetHost = prefixHost('platform', platformDomain);
  const idpFallback = hostWithScheme(scheme, idpHost) || 'http://127.0.0.1:9000';

  return {
    platformDomain,
    projectsDomain,
    scheme,
    allowInsecure: env.ALLOW_INSECURE_ENDPOINTS === '1' || scheme === 'http',
    devIdpEnabled,
    authHost,
    apiHost,
    idpHost,
    cabinetHost,
    authOrigin: hostWithScheme(scheme, authHost),
    apiOrigin: hostWithScheme(scheme, apiHost),
    cabinetOrigin: hostWithScheme(scheme, cabinetHost || platformDomain),
    devIdpOrigin: devIdpEnabled ? normalizeOrigin(env.DEV_IDP_ORIGIN, idpFallback) : '',
  };
}

function resolveS3Config(
  env: IVpsEnv,
  domains: Pick<IVpsResolvedConfig, 'platformDomain' | 'scheme'>,
): Pick<
  IVpsResolvedConfig,
  | 's3InternalEndpoint'
  | 's3PublicEndpoint'
  | 's3ProviderEndpoint'
  | 's3InternalVirtualOrigin'
  | 's3Credentials'
  | 's3PublicReadCredentials'
  | 's3Region'
  | 'projectsBucket'
  | 'codeBucket'
  | 'codePrivateBucket'
  | 'cdnBucket'
  | 'garageWebEndpoint'
  | 'garageWebDomain'
  | 'codeOrigin'
  | 'cdnOrigin'
  | 'mediaCdnOrigin'
  | 'platformCodeBase'
> {
  const s3InternalEndpoint = normalizeOrigin(env.S3_INTERNAL_ENDPOINT, '');
  const s3PublicEndpoint = normalizeOrigin(env.S3_PUBLIC_ENDPOINT, '');
  const s3ProviderEndpoint = s3InternalEndpoint ? s3ProviderEndpointOf(s3InternalEndpoint) : s3PublicEndpoint;
  const s3InternalVirtualOrigin = s3InternalEndpoint.startsWith('http://')
    ? new URL(s3ProviderEndpoint).origin
    : '';

  const projectsBucket = strOr(env.S3_BUCKET_PROJECTS, 'mosetta-projects');
  const codeBucket = strOr(env.S3_BUCKET_CODE, 'mosetta-code');
  const codePrivateBucket = strOr(env.S3_BUCKET_CODE_PRIVATE, 'mosetta-code-private');
  const cdnBucket = strOr(env.S3_BUCKET_CDN, 'mosetta-cdn');
  if (new Set([codeBucket, cdnBucket, projectsBucket, codePrivateBucket]).size !== 4) {
    throw new VpsConfigError('Public and private S3 buckets must have distinct names');
  }


  const joinBucket = (base: string, bucket: string): string => (base ? `${base}/${bucket}` : '');
  const subOrigin = (sub: string): string => hostWithScheme(domains.scheme, prefixHost(sub, domains.platformDomain));

  const codeOrigin = normalizeOrigin(
    env.CODE_PUBLIC_ORIGIN,
    joinBucket(s3PublicEndpoint, codeBucket) || subOrigin('code') || joinBucket(s3InternalEndpoint, codeBucket),
  );
  const cdnOrigin = normalizeOrigin(
    env.CDN_PUBLIC_ORIGIN,
    joinBucket(s3PublicEndpoint, cdnBucket) || subOrigin('cdn') || joinBucket(s3InternalEndpoint, cdnBucket),
  );
  const mediaCdnFallback = subOrigin('cdn') || `${s3PublicEndpoint || s3InternalEndpoint}/${cdnBucket}`;

  return {
    s3InternalEndpoint,
    s3PublicEndpoint,
    s3ProviderEndpoint,
    s3InternalVirtualOrigin,
    s3Credentials: s3CredentialsOf(env.S3_ACCESS_KEY_ID, env.S3_SECRET_ACCESS_KEY),
    s3PublicReadCredentials: publicReaderOf(env),
    s3Region: strOr(env.S3_REGION, 'auto'),
    projectsBucket,
    codeBucket,
    codePrivateBucket,
    cdnBucket,
    garageWebEndpoint: normalizeOrigin(env.GARAGE_WEB_ENDPOINT, ''),
    garageWebDomain: strOr(env.GARAGE_WEB_DOMAIN, 'web.garage.internal').toLowerCase(),
    codeOrigin,
    cdnOrigin,
    mediaCdnOrigin: normalizeOrigin(env.CDN_PUBLIC_ORIGIN, mediaCdnFallback),
    platformCodeBase: codeOrigin ? `${codeOrigin}/projects/platform/` : '',
  };
}

/** Resolves all domain, origin, S3, and template settings once from `IVpsEnv`. */
export function resolveVpsConfig(env: IVpsEnv): IVpsResolvedConfig {
  const domains = resolveDomains(env);
  const s3 = resolveS3Config(env, domains);
  return {
    env,
    ...domains,
    ...s3,
    internalSecret: optStr(env.IDENTITY_INTERNAL_SECRET) ?? optStr(env.PLATFORM_INTERNAL_SECRET),
    templateData: resolveRootProjectTemplate(env.ROOT_PROJECT_TEMPLATE, domains.devIdpEnabled, env.NEWCOMER_PROJECT_LIMIT),
  };
}
