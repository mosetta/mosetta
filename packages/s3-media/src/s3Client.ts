import { AppError, Errors } from '@mosetta/core';
import { encodeKey, safeStoreKey } from '@mosetta/stores';
import type { IS3Credentials } from '@mosetta/stores';
import { S3MediaConfigError, S3MediaUpstreamError } from './errors';
import { S3_DEFAULT_REGION, S3_UNSIGNED_PAYLOAD, S3SigV4Signer } from './s3SigV4Signer';
import { EMPTY_SHA256_HEX, Sha256StreamHasher } from './streamingSha256';

export type TS3EndpointTarget = 'internal' | 'presign';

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

export interface IS3PutObjectRequest {
  readonly bucket: string;
  readonly key: string;
  readonly body: ReadableStream<Uint8Array> | Uint8Array;
  readonly options?: IS3PutOptions;
}

export type TS3PutArgs = [
  bucket: string,
  key: string,
  body: ReadableStream<Uint8Array> | Uint8Array,
  options?: IS3PutOptions,
];

export interface IS3PresignOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly expiresSeconds: number;
  readonly now?: Date;
}

type TStreamingRequestInit = RequestInit & { duplex?: 'half' };

interface ISignedFetchRequest {
  readonly method: 'HEAD' | 'GET' | 'PUT' | 'DELETE';
  readonly bucket: string;
  readonly key: string;
  readonly payloadHash?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly body?: BodyInit;
  readonly streaming?: boolean;
}

function resolvePutPayloadHash(
  body: ReadableStream<Uint8Array> | Uint8Array,
  options?: IS3PutOptions,
): string {
  if (options?.unsignedPayload) return S3_UNSIGNED_PAYLOAD;
  if (options?.sha256) return options.sha256;
  if (body instanceof Uint8Array) return Sha256StreamHasher.hashHex(body);
  return S3_UNSIGNED_PAYLOAD;
}

function buildPutHeaders(
  body: ReadableStream<Uint8Array> | Uint8Array,
  options?: IS3PutOptions,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options?.contentType) headers['content-type'] = options.contentType;
  if (options?.contentLength !== undefined) {
    headers['content-length'] = String(options.contentLength);
  } else if (body instanceof Uint8Array) {
    headers['content-length'] = String(body.byteLength);
  }
  if (options?.cacheControl) headers['cache-control'] = options.cacheControl;
  if (options?.ifMatch) headers['if-match'] = options.ifMatch;
  if (options?.ifNoneMatch) headers['if-none-match'] = options.ifNoneMatch;
  return headers;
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
      throw new S3MediaConfigError('S3 client requires non-empty accessKeyId and secretAccessKey');
    }
    this.internalEndpoint = S3SigV4Signer.normalizeEndpointUrl(config.internalEndpoint, true);
    this.presignEndpoint = config.presignEndpoint !== undefined
      ? S3SigV4Signer.normalizeEndpointUrl(config.presignEndpoint, true)
      : this.internalEndpoint;
    this.region = config.region && config.region.trim() ? config.region.trim() : S3_DEFAULT_REGION;
    this.#credentials = config.credentials;
    this.#fetchImpl = (config.fetch ?? fetch).bind(globalThis);
    this.#now = config.now ?? Date.now;
  }

  objectUrl(bucket: string, key: string, target: TS3EndpointTarget = 'internal'): string {
    if (!bucket || bucket.includes('/') || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bucket)) {
      throw new S3MediaConfigError('S3 bucket name must be a non-empty path segment');
    }
    const base = target === 'presign' ? this.presignEndpoint : this.internalEndpoint;
    return `${base}${encodeURIComponent(bucket)}/${encodeKey(safeStoreKey(key))}`;
  }

  async #send(request: ISignedFetchRequest): Promise<Response> {
    const url = this.objectUrl(request.bucket, request.key, 'internal');
    const signed = await S3SigV4Signer.signRequest({
      method: request.method,
      url,
      credentials: this.#credentials,
      region: this.region,
      payloadHash: request.payloadHash ?? EMPTY_SHA256_HEX,
      now: new Date(this.#now()),
    });
    const init: TStreamingRequestInit = {
      method: request.method,
      headers: { ...signed, ...request.extraHeaders },
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.streaming ? { duplex: 'half' } : {}),
    };
    try {
      return await this.#fetchImpl(url, init);
    } catch (caught) {
      if (AppError.isAnyAppError(caught)) {
        throw caught;
      }
      throw S3MediaUpstreamError.network(request.method, Errors.toError(caught));
    }
  }

  head(bucket: string, key: string): Promise<Response> {
    return this.#send({ method: 'HEAD', bucket, key });
  }

  get(bucket: string, key: string, options?: IS3GetOptions): Promise<Response> {
    const extraHeaders: Record<string, string> = {};
    if (options?.ifMatch) extraHeaders['if-match'] = options.ifMatch;
    if (options?.range) extraHeaders.range = options.range;
    return this.#send({ method: 'GET', bucket, key, extraHeaders });
  }

  putObject(request: IS3PutObjectRequest): Promise<Response> {
    const isBuffer = request.body instanceof Uint8Array;
    return this.#send({
      method: 'PUT',
      bucket: request.bucket,
      key: request.key,
      payloadHash: resolvePutPayloadHash(request.body, request.options),
      extraHeaders: buildPutHeaders(request.body, request.options),
      body: isBuffer ? S3SigV4Signer.toArrayBuffer(request.body) : request.body,
      streaming: !isBuffer,
    });
  }

  put(...args: TS3PutArgs): Promise<Response> {
    const [bucket, key, body, options] = args;
    return this.putObject({ bucket, key, body, options });
  }

  delete(bucket: string, key: string): Promise<Response> {
    return this.#send({ method: 'DELETE', bucket, key });
  }

  presignPut(bucket: string, key: string, options: IS3PresignOptions): Promise<string> {
    const url = this.objectUrl(bucket, key, 'presign');
    return S3SigV4Signer.presignUrl({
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

export { S3Client as S3ObjectClient };
export type { IS3PresignUrlOptions, IS3SignedHeaders, IS3SignRequestOptions } from './s3SigV4Signer';
