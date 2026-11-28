import { IdentityError } from '@mosetta/identity';
import { safeStoreKey } from '@mosetta/stores';
import type { IS3Connector, IStoreConnector } from '@mosetta/stores';
import type { IManagedMediaProfile } from '@mosetta/tenancy';
import { MediaValidator } from './mediaValidation';

export interface IMediaBindingsOptions {
  /** Allow `http:` for internal S3 endpoints (e.g. local Garage/MinIO on a private network). */
  readonly allowInsecureEndpoint?: boolean;
  /** Optional public HTTPS S3 endpoint used for browser presigned PUT URLs when `endpoint` is internal. */
  readonly publicEndpoint?: string;
}

export interface IMediaBaseUrlOptions {
  readonly allowHttp?: boolean;
  readonly allowPrivateHttp?: boolean;
}

export interface IMediaResolvedConnectors {
  readonly working: IS3Connector;
  readonly published: IS3Connector;
  readonly publicBase: string;
}

const PROFILE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const LOOPBACK_OR_PRIVATE_IPV4_RE = /^(?:127|10)\.\d{1,3}\.\d{1,3}\.\d{1,3}$|^192\.168\.\d{1,3}\.\d{1,3}$/;
const PRIVATE_172_IPV4_RE = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/;

const PROFILE_KEYS: ReadonlySet<string> = new Set(['id', 'endpoint', 'privateBucket', 'publicBucket', 'publicBase']);
const PROFILE_KEYS_WITH_PUBLIC_ENDPOINT: ReadonlySet<string> = new Set([...PROFILE_KEYS, 'publicEndpoint']);

function isValidStorePrefix(value: string): boolean {
  return value.length > 0
    && !value.startsWith('/')
    && value.endsWith('/')
    && value === safeStoreKey(value, { allowTrailingSlash: true });
}

function allowPrivateHttpFor(options?: IMediaBindingsOptions, publicEndpointRaw?: unknown): boolean {
  if (options?.allowInsecureEndpoint === true) return true;
  return Boolean(options?.publicEndpoint || (typeof publicEndpointRaw === 'string' && publicEndpointRaw.trim()));
}

function isValidProfileFields(raw: Record<string, unknown>): boolean {
  return typeof raw.id === 'string'
    && PROFILE_ID_RE.test(raw.id)
    && typeof raw.privateBucket === 'string'
    && BUCKET_NAME_RE.test(raw.privateBucket)
    && typeof raw.publicBucket === 'string'
    && BUCKET_NAME_RE.test(raw.publicBucket)
    && raw.privateBucket !== raw.publicBucket;
}

/** Validates managed media storage profiles, base URLs, and S3/web store connectors. */
export class MediaBindingConfig {
  static isLoopbackOrPrivateHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) {
      return true;
    }
    if (!host.includes('.') && !host.includes(':')) return true;
    if (LOOPBACK_OR_PRIVATE_IPV4_RE.test(host)) return true;
    const match172 = PRIVATE_172_IPV4_RE.exec(host);
    if (!match172) return false;
    const second = Number(match172[1]);
    return second >= 16 && second <= 31;
  }

  static parseBaseUrl(value: unknown, options?: IMediaBaseUrlOptions): string {
    if (typeof value !== 'string') throw new IdentityError('INVALID_CONFIG');
    const url = new URL(value);
    const httpAllowed = options?.allowHttp === true
      || (options?.allowPrivateHttp === true && MediaBindingConfig.isLoopbackOrPrivateHost(url.hostname));
    const protocolOk = url.protocol === 'https:' || (httpAllowed && url.protocol === 'http:');
    if (!protocolOk || url.username || url.password || url.search || url.hash) {
      throw new IdentityError('INVALID_CONFIG');
    }
    return url.toString().replace(/\/?$/, '/');
  }

  /** Validates and normalizes a managed media storage profile. */
  static parseProfile(value: unknown, options?: IMediaBindingsOptions): IManagedMediaProfile {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new IdentityError('INVALID_CONFIG');
    }
    const raw = value as Record<string, unknown>;
    const allowedKeys = options?.allowInsecureEndpoint || typeof raw.publicEndpoint === 'string'
      ? PROFILE_KEYS_WITH_PUBLIC_ENDPOINT
      : PROFILE_KEYS;
    if (!MediaValidator.hasOnlyKeys(raw, allowedKeys) || !isValidProfileFields(raw)) {
      throw new IdentityError('INVALID_CONFIG');
    }
    if (raw.publicEndpoint !== undefined) {
      MediaBindingConfig.parseBaseUrl(raw.publicEndpoint, { allowHttp: options?.allowInsecureEndpoint });
    }
    const endpointAllowHttp = options?.allowInsecureEndpoint === true;
    const endpointAllowPrivateHttp = allowPrivateHttpFor(options, raw.publicEndpoint);
    return {
      id: raw.id as string,
      endpoint: MediaBindingConfig.parseBaseUrl(raw.endpoint, {
        allowHttp: endpointAllowHttp,
        allowPrivateHttp: endpointAllowPrivateHttp,
      }),
      privateBucket: raw.privateBucket as string,
      publicBucket: raw.publicBucket as string,
      publicBase: MediaBindingConfig.parseBaseUrl(raw.publicBase, { allowHttp: options?.allowInsecureEndpoint }),
    };
  }

  /** Validates and extracts the content/media S3 + public web connectors matching a managed media profile. */
  static extractConnectors(
    profile: IManagedMediaProfile,
    providers: readonly IStoreConnector[],
    options?: IMediaBindingsOptions,
  ): IMediaResolvedConnectors {
    const content = providers.filter(
      (one) => one.store === 'content' && one.intent === 'read-write' && one.connector.transport === 's3',
    );
    const pub = providers.filter((one) => one.store === 'media' && one.connector.transport === 's3');
    const web = providers.filter((one) => one.store === 'media' && one.connector.transport === 'web');
    if (content.length !== 1 || pub.length !== 1 || web.length !== 1) {
      throw new IdentityError('INVALID_CONFIG');
    }
    const working = content[0].connector as IS3Connector;
    const published = pub[0].connector as IS3Connector;
    const webUrl = web[0].connector.transport === 'web' ? web[0].connector.url : '';
    const publicBase = MediaBindingConfig.parseBaseUrl(webUrl, { allowHttp: options?.allowInsecureEndpoint });
    const endpointOpts: IMediaBaseUrlOptions = {
      allowHttp: options?.allowInsecureEndpoint === true,
      allowPrivateHttp: allowPrivateHttpFor(options),
    };
    const resolved: IMediaResolvedConnectors = { working, published, publicBase };
    if (!MediaBindingConfig.#connectorsMatchProfile(profile, resolved, endpointOpts)) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return resolved;
  }

  static #connectorsMatchProfile(
    profile: IManagedMediaProfile,
    resolved: IMediaResolvedConnectors,
    endpointOpts: IMediaBaseUrlOptions,
  ): boolean {
    const { working, published, publicBase } = resolved;
    const hasCredentials = Boolean(working.credentials?.accessKeyId && working.credentials.secretAccessKey);
    const workingPrefix = working.prefix ?? '';
    const publishedPrefix = published.prefix ?? '';
    if (!hasCredentials || !isValidStorePrefix(workingPrefix) || !isValidStorePrefix(publishedPrefix)) {
      return false;
    }
    return MediaBindingConfig.parseBaseUrl(working.endpoint, endpointOpts) === profile.endpoint
      && MediaBindingConfig.parseBaseUrl(published.endpoint, endpointOpts) === profile.endpoint
      && working.bucket === profile.privateBucket
      && published.bucket === profile.publicBucket
      && publicBase === new URL(publishedPrefix, profile.publicBase).toString();
  }
}
