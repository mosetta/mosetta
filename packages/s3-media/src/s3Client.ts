import { IdentityError } from '@mosetta/identity';
import { encodeKey, MAX_PRESIGN_SECONDS } from '@mosetta/stores';
import type { IS3Credentials } from '@mosetta/stores';
import { bytesToHex, EMPTY_SHA256_HEX, sha256Hex } from './streamingSha256';

const ALGORITHM = 'AWS4-HMAC-SHA256';
const DEFAULT_REGION = 'auto';
const SERVICE = 's3';
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

const encoder = new TextEncoder();

export interface IS3ClientConfig {
  /** Server-to-S3 endpoint (e.g. `http://garage:3900/` or `https://s3.internal/`). */
  readonly internalEndpoint: string;
  /** Browser-reachable endpoint for presigned PUT URLs (defaults to `internalEndpoint`). */
  readonly presignEndpoint?: string;
  readonly credentials: IS3Credentials;
  /** SigV4 signing region (defaults to `'auto'`). */
  readonly region?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export interface IS3GetOptions {
  readonly ifMatch?: string;
  readonly range?: string;
}

export interface IS3PutOptions {
  readonly contentType?: string;
  readonly contentLength?: number;
  readonly cacheControl?: string;
  readonly ifMatch?: string;
  readonly ifNoneMatch?: '*';
  /** Known lowercase hex SHA-256 of the body; used for `x-amz-content-sha256` unless `unsignedPayload` is set. */
  readonly sha256?: string;
  /** Force `x-amz-content-sha256: UNSIGNED-PAYLOAD` even when `sha256` or a `Uint8Array` body is given. */
  readonly unsignedPayload?: boolean;
}

export interface IS3PresignOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly expiresSeconds: number;
  readonly now?: Date;
}

export interface IS3SignedHeaders {
  readonly 'x-amz-date': string;
  readonly 'x-amz-content-sha256': string;
  readonly Authorization: string;
}

type TStreamingRequestInit = RequestInit & { duplex?: 'half' };

function bytesOf(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key instanceof Uint8Array ? bytesOf(key) : key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalPath(pathname: string): string {
  return pathname.split('/').map((segment) => rfc3986(decodeURIComponent(segment))).join('/');
}

function canonicalQuery(searchParams: URLSearchParams): string {
  const pairs: [string, string][] = [];
  searchParams.forEach((value, key) => pairs.push([rfc3986(key), rfc3986(value)]));
  pairs.sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function amzDate(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

async function deriveSignature(
  credentials: IS3Credentials,
  dateStamp: string,
  region: string,
  stringToSign: string,
): Promise<string> {
  const kDate = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, SERVICE);
  const kSigning = await hmac(kService, 'aws4_request');
  return bytesToHex(new Uint8Array(await hmac(kSigning, stringToSign)));
}

export function normalizeEndpointUrl(value: string, allowHttp: boolean): string {
  if (typeof value !== 'string' || !value) {
    throw new IdentityError('INVALID_CONFIG');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new IdentityError('INVALID_CONFIG');
  }
  const protocolAllowed = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
  if (!protocolAllowed || url.username || url.password || url.search || url.hash) {
    throw new IdentityError('INVALID_CONFIG');
  }
  return url.toString().replace(/\/?$/, '/');
}

/** Computes AWS SigV4 Authorization headers with configurable region and payload hash (`UNSIGNED-PAYLOAD` supported). */
export async function signS3Request(options: {
  readonly method: string;
  readonly url: string;
  readonly credentials: IS3Credentials;
  readonly region?: string;
  readonly payloadHash?: string;
  readonly now?: Date;
}): Promise<IS3SignedHeaders> {
  const url = new URL(options.url);
  const region = options.region ?? DEFAULT_REGION;
  const date = amzDate(options.now ?? new Date());
  const dateStamp = date.slice(0, 8);
  const payloadHash = options.payloadHash ?? EMPTY_SHA256_HEX;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${date}\n`;
  const canonicalRequest = [
    options.method.toUpperCase(),
    canonicalPath(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/${SERVICE}/aws4_request`;
  const stringToSign = [ALGORITHM, date, scope, sha256Hex(canonicalRequest)].join('\n');
  const sig = await deriveSignature(options.credentials, dateStamp, region, stringToSign);
  return {
    'x-amz-date': date,
    'x-amz-content-sha256': payloadHash,
    Authorization: `${ALGORITHM} Credential=${options.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
  };
}

/** Computes an AWS SigV4 query-presigned URL with configurable region and signed headers. */
export async function presignS3Url(options: {
  readonly method: string;
  readonly url: string;
  readonly credentials: IS3Credentials;
  readonly region?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly expiresSeconds: number;
  readonly now?: Date;
}): Promise<string> {
  const expires = Math.floor(options.expiresSeconds);
  if (!(expires > 0 && expires <= MAX_PRESIGN_SECONDS)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const region = options.region ?? DEFAULT_REGION;
  const normalizedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    const lower = key.toLowerCase();
    if (lower !== 'host') {
      normalizedHeaders[lower] = value.trim();
    }
  }

  const url = new URL(options.url);
  const date = amzDate(options.now ?? new Date());
  const dateStamp = date.slice(0, 8);
  const scope = `${dateStamp}/${region}/${SERVICE}/aws4_request`;
  const names = ['host', ...Object.keys(normalizedHeaders)].sort();
  const signedHeaders = names.join(';');

  url.searchParams.set('X-Amz-Algorithm', ALGORITHM);
  url.searchParams.set('X-Amz-Credential', `${options.credentials.accessKeyId}/${scope}`);
  url.searchParams.set('X-Amz-Date', date);
  url.searchParams.set('X-Amz-Expires', String(expires));
  url.searchParams.set('X-Amz-SignedHeaders', signedHeaders);

  const canonicalHeaders = names
    .map((name) => `${name}:${name === 'host' ? url.host : normalizedHeaders[name]}\n`)
    .join('');
  const canonicalRequest = [
    options.method.toUpperCase(),
    canonicalPath(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    UNSIGNED_PAYLOAD,
  ].join('\n');
  const stringToSign = [ALGORITHM, date, scope, sha256Hex(canonicalRequest)].join('\n');
  const sig = await deriveSignature(options.credentials, dateStamp, region, stringToSign);
  url.searchParams.set('X-Amz-Signature', sig);
  return url.toString();
}

/**
 * Focused path-style S3 HTTP client over Web Fetch + SigV4 with split internal/presign endpoints.
 */
export class S3Client {
  readonly internalEndpoint: string;

  readonly presignEndpoint: string;

  readonly region: string;

  readonly #credentials: IS3Credentials;

  readonly #fetchImpl: typeof fetch;

  readonly #now: () => number;

  constructor(config: IS3ClientConfig) {
    if (
      !config.credentials
      || !config.credentials.accessKeyId
      || !config.credentials.secretAccessKey
    ) {
      throw new IdentityError('INVALID_CONFIG');
    }
    this.internalEndpoint = normalizeEndpointUrl(config.internalEndpoint, true);
    this.presignEndpoint = config.presignEndpoint !== undefined
      ? normalizeEndpointUrl(config.presignEndpoint, true)
      : this.internalEndpoint;
    this.region = config.region && config.region.trim() ? config.region.trim() : DEFAULT_REGION;
    this.#credentials = config.credentials;
    this.#fetchImpl = (config.fetch ?? fetch).bind(globalThis);
    this.#now = config.now ?? Date.now;
  }

  objectUrl(bucket: string, key: string, target: 'internal' | 'presign' = 'internal'): string {
    if (!bucket) {
      throw new IdentityError('INVALID_CONFIG');
    }
    const base = target === 'presign' ? this.presignEndpoint : this.internalEndpoint;
    return `${base}${encodeURIComponent(bucket)}/${encodeKey(key)}`;
  }

  async head(bucket: string, key: string): Promise<Response> {
    const url = this.objectUrl(bucket, key, 'internal');
    const signed = await signS3Request({
      method: 'HEAD',
      url,
      credentials: this.#credentials,
      region: this.region,
      payloadHash: EMPTY_SHA256_HEX,
      now: new Date(this.#now()),
    });
    return this.#fetchImpl(url, { method: 'HEAD', headers: { ...signed } });
  }

  async get(bucket: string, key: string, options?: IS3GetOptions): Promise<Response> {
    const url = this.objectUrl(bucket, key, 'internal');
    const signed = await signS3Request({
      method: 'GET',
      url,
      credentials: this.#credentials,
      region: this.region,
      payloadHash: EMPTY_SHA256_HEX,
      now: new Date(this.#now()),
    });
    const headers: Record<string, string> = { ...signed };
    if (options?.ifMatch) headers['if-match'] = options.ifMatch;
    if (options?.range) headers.range = options.range;
    return this.#fetchImpl(url, { method: 'GET', headers });
  }

  async put(
    bucket: string,
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array,
    options?: IS3PutOptions,
  ): Promise<Response> {
    const url = this.objectUrl(bucket, key, 'internal');
    const isBuffer = body instanceof Uint8Array;
    const payloadHash = options?.unsignedPayload
      ? UNSIGNED_PAYLOAD
      : options?.sha256
        ? options.sha256
        : isBuffer
          ? sha256Hex(body)
          : UNSIGNED_PAYLOAD;

    const signed = await signS3Request({
      method: 'PUT',
      url,
      credentials: this.#credentials,
      region: this.region,
      payloadHash,
      now: new Date(this.#now()),
    });
    const headers: Record<string, string> = { ...signed };
    if (options?.contentType) headers['content-type'] = options.contentType;
    if (options?.contentLength !== undefined) {
      headers['content-length'] = String(options.contentLength);
    } else if (isBuffer) {
      headers['content-length'] = String(body.byteLength);
    }
    if (options?.cacheControl) headers['cache-control'] = options.cacheControl;
    if (options?.ifMatch) headers['if-match'] = options.ifMatch;
    if (options?.ifNoneMatch) headers['if-none-match'] = options.ifNoneMatch;

    const init: TStreamingRequestInit = {
      method: 'PUT',
      headers,
      body: isBuffer ? bytesOf(body) : body,
      ...(isBuffer ? {} : { duplex: 'half' }),
    };
    return this.#fetchImpl(url, init);
  }

  async delete(bucket: string, key: string): Promise<Response> {
    const url = this.objectUrl(bucket, key, 'internal');
    const signed = await signS3Request({
      method: 'DELETE',
      url,
      credentials: this.#credentials,
      region: this.region,
      payloadHash: EMPTY_SHA256_HEX,
      now: new Date(this.#now()),
    });
    return this.#fetchImpl(url, { method: 'DELETE', headers: { ...signed } });
  }

  presignPut(bucket: string, key: string, options: IS3PresignOptions): Promise<string> {
    const url = this.objectUrl(bucket, key, 'presign');
    return presignS3Url({
      method: 'PUT',
      url,
      credentials: this.#credentials,
      region: this.region,
      headers: options.headers,
      expiresSeconds: options.expiresSeconds,
      now: options.now ?? new Date(this.#now()),
    });
  }
}
