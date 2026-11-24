import { IdentityError } from '@mosetta/identity';
import { PRIVATE_MEDIA_PREFIX } from '@mosetta/content/media';
import { presignUrl, safeStoreKey } from '@mosetta/stores';
import type { IS3Connector, IStoreConnector } from '@mosetta/stores';
import { mediaStorageFingerprint } from '@mosetta/tenancy';
import type {
  IManagedMediaProfile,
  IMediaTicketRecord,
  IProjectMediaStorageBinding,
  IProjectRecord,
} from '@mosetta/tenancy';
import type { IMediaStorageBinding } from './storageModel';

export interface IMediaBindingsOptions {
  /** Allow `http:` for internal S3 endpoints (e.g. local Garage/MinIO on a private network). */
  readonly allowInsecureEndpoint?: boolean;
  /** Optional public HTTPS S3 endpoint used for browser presigned PUT URLs when `endpoint` is internal. */
  readonly publicEndpoint?: string;
}

const prefix = (value: string): boolean => typeof value === 'string'
  && value.length > 0
  && !value.startsWith('/')
  && value.endsWith('/')
  && value === safeStoreKey(value, { allowTrailingSlash: true });

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (!host.includes('.') && !host.includes(':')) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  const match172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function parseMediaBaseUrl(
  value: unknown,
  options?: { readonly allowHttp?: boolean; readonly allowPrivateHttp?: boolean },
): string {
  if (typeof value !== 'string') throw new IdentityError('INVALID_CONFIG');
  const url = new URL(value);
  const httpAllowed = options?.allowHttp === true
    || (options?.allowPrivateHttp === true && isLoopbackOrPrivateHost(url.hostname));
  const protocolOk = url.protocol === 'https:' || (httpAllowed && url.protocol === 'http:');
  if (!protocolOk || url.username || url.password || url.search || url.hash) {
    throw new IdentityError('INVALID_CONFIG');
  }
  return url.toString().replace(/\/?$/, '/');
}

const PROFILE_KEYS = new Set(['id', 'endpoint', 'privateBucket', 'publicBucket', 'publicBase']);
const PROFILE_KEYS_WITH_PUBLIC_ENDPOINT = new Set([...PROFILE_KEYS, 'publicEndpoint']);

function allowPrivateHttpFor(options?: IMediaBindingsOptions, publicEndpointRaw?: unknown): boolean {
  if (options?.allowInsecureEndpoint === true) return true;
  return Boolean(options?.publicEndpoint || typeof publicEndpointRaw === 'string' && publicEndpointRaw.trim());
}

/** Validates and normalizes a managed media storage profile. */
export function profileOf(value: unknown, options?: IMediaBindingsOptions): IManagedMediaProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('INVALID_CONFIG');
  const p = value as Record<string, unknown>;
  const allowedKeys = options?.allowInsecureEndpoint || typeof p.publicEndpoint === 'string'
    ? PROFILE_KEYS_WITH_PUBLIC_ENDPOINT
    : PROFILE_KEYS;
  if (Object.keys(p).some((key) => !allowedKeys.has(key))) throw new IdentityError('INVALID_CONFIG');
  if (
    typeof p.id !== 'string'
    || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.id)
    || typeof p.privateBucket !== 'string'
    || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(p.privateBucket)
    || typeof p.publicBucket !== 'string'
    || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(p.publicBucket)
    || p.privateBucket === p.publicBucket
  ) {
    throw new IdentityError('INVALID_CONFIG');
  }
  if (p.publicEndpoint !== undefined) {
    parseMediaBaseUrl(p.publicEndpoint, { allowHttp: options?.allowInsecureEndpoint });
  }
  const endpointAllowHttp = options?.allowInsecureEndpoint === true;
  const endpointAllowPrivateHttp = allowPrivateHttpFor(options, p.publicEndpoint);
  return {
    id: p.id,
    endpoint: parseMediaBaseUrl(p.endpoint, { allowHttp: endpointAllowHttp, allowPrivateHttp: endpointAllowPrivateHttp }),
    privateBucket: p.privateBucket,
    publicBucket: p.publicBucket,
    publicBase: parseMediaBaseUrl(p.publicBase, { allowHttp: options?.allowInsecureEndpoint }),
  };
}

/** Validates and extracts the content/media S3 + public web connectors matching a managed media profile. */
export function connectors(
  profile: IManagedMediaProfile,
  providers: readonly IStoreConnector[],
  options?: IMediaBindingsOptions,
): { readonly working: IS3Connector; readonly published: IS3Connector; readonly publicBase: string } {
  const content = providers.filter((one) => one.store === 'content' && one.intent === 'read-write' && one.connector.transport === 's3');
  const pub = providers.filter((one) => one.store === 'media' && one.connector.transport === 's3');
  const web = providers.filter((one) => one.store === 'media' && one.connector.transport === 'web');
  if (content.length !== 1 || pub.length !== 1 || web.length !== 1) throw new IdentityError('INVALID_CONFIG');
  const working = content[0].connector as IS3Connector;
  const published = pub[0].connector as IS3Connector;
  const publicBase = parseMediaBaseUrl(web[0].connector.transport === 'web' ? web[0].connector.url : '', {
    allowHttp: options?.allowInsecureEndpoint,
  });
  const endpointOpts = {
    allowHttp: options?.allowInsecureEndpoint === true,
    allowPrivateHttp: allowPrivateHttpFor(options),
  };
  if (
    parseMediaBaseUrl(working.endpoint, endpointOpts) !== profile.endpoint
    || parseMediaBaseUrl(published.endpoint, endpointOpts) !== profile.endpoint
    || working.bucket !== profile.privateBucket
    || published.bucket !== profile.publicBucket
    || !working.credentials
    || !working.credentials.accessKeyId
    || !working.credentials.secretAccessKey
    || !prefix(working.prefix ?? '')
    || !prefix(published.prefix ?? '')
    || publicBase !== new URL(published.prefix!, profile.publicBase).toString()
  ) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  return { working, published, publicBase };
}

/** Root-only allocation plan from the trusted profile, actual primary descriptor and providers. */
export async function createManagedMediaBinding(
  profileInput: IManagedMediaProfile | null,
  project: IProjectRecord,
  providers: readonly IStoreConnector[],
  options?: IMediaBindingsOptions,
): Promise<IProjectMediaStorageBinding> {
  const profile = profileOf(profileInput, options);
  const { working, published, publicBase } = connectors(profile, providers, options);
  if (
    project.mode !== 'shared'
    || project.storage.bucket !== null && project.storage.bucket !== profile.privateBucket
    || working.prefix !== project.storage.prefix
    || !project.storage.prefix.split('/').includes(project.id)
    || !published.prefix!.split('/').includes(project.id)
  ) {
    throw new IdentityError('INVALID_CONFIG');
  }
  const physical = {
    projectId: project.id,
    profileId: profile.id,
    endpoint: profile.endpoint,
    privateBucket: profile.privateBucket,
    privatePrefix: working.prefix,
    publicBucket: profile.publicBucket,
    publicPrefix: published.prefix!,
    publicBase,
  };
  return { ...physical, bindingId: crypto.randomUUID(), physicalFingerprint: await mediaStorageFingerprint(physical) };
}

/** Issues a presigned S3 PUT URL for a private media staging ticket (supports separate public presign endpoint). */
export async function presignMediaStagingUpload(
  input: {
    readonly endpoint: string;
    readonly publicEndpoint?: string;
    readonly bucket: string;
    readonly privatePrefix: string;
    readonly credentials: NonNullable<IS3Connector['credentials']>;
  },
  ticket: IMediaTicketRecord,
  checkpoint: () => void,
  now: () => number = Date.now,
): ReturnType<IMediaStorageBinding['issue']> {
  const at = now();
  if (ticket.expiresAtMs - at < 1000) throw new IdentityError('INVALID_PASS');
  const headers = { 'content-type': ticket.type, 'if-none-match': '*', 'cache-control': 'private, no-store' };
  const key = input.privatePrefix + PRIVATE_MEDIA_PREFIX + safeStoreKey(ticket.stagingKey);
  const signingBase = input.publicEndpoint ? input.publicEndpoint.replace(/\/?$/, '/') : input.endpoint;
  const url = new URL(`${input.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`, signingBase);
  checkpoint();
  const signed = await presignUrl({
    url: url.toString(),
    credentials: input.credentials,
    method: 'PUT',
    headers: { ...headers, 'content-length': String(ticket.size) },
    expiresSeconds: Math.max(1, Math.floor((ticket.expiresAtMs - at) / 1000)),
    now: new Date(at),
  });
  checkpoint();
  if (ticket.expiresAtMs <= now()) throw new IdentityError('INVALID_PASS');
  return { method: 'PUT', url: signed, headers };
}
