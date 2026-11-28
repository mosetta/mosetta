import { ErrorGate, Errors } from '@mosetta/core';
import type { TResult } from '@mosetta/core';
import { MAX_PRESIGN_SECONDS } from '@mosetta/stores';
import type { IS3Credentials } from '@mosetta/stores';
import { S3MediaConfigError, S3MediaRequestError } from './errors';
import { EMPTY_SHA256_HEX, Sha256StreamHasher } from './streamingSha256';

const ALGORITHM = 'AWS4-HMAC-SHA256';
const SERVICE = 's3';

export const S3_DEFAULT_REGION = 'auto';
export const S3_UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

const encoder = new TextEncoder();

export interface IS3SignedHeaders {
  readonly 'x-amz-date': string;
  readonly 'x-amz-content-sha256': string;
  readonly Authorization: string;
}

export interface IS3SignRequestOptions {
  readonly method: string;
  readonly url: string;
  readonly credentials: IS3Credentials;
  readonly region?: string;
  readonly payloadHash?: string;
  readonly now?: Date;
}

export interface IS3PresignUrlOptions {
  readonly method: string;
  readonly url: string;
  readonly credentials: IS3Credentials;
  readonly region?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly expiresSeconds: number;
  readonly now?: Date;
}

interface ISigV4DerivationInput {
  readonly credentials: IS3Credentials;
  readonly dateStamp: string;
  readonly region: string;
  readonly stringToSign: string;
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalPath(pathname: string): string {
  try {
    return pathname.split('/').map((segment) => rfc3986(decodeURIComponent(segment))).join('/');
  } catch (caught) {
    throw new S3MediaRequestError('S3 request URL contains malformed percent-encoding', {
      parentError: Errors.toError(caught),
    });
  }
}

function canonicalQuery(searchParams: URLSearchParams): string {
  const pairs: [string, string][] = [];
  searchParams.forEach((value, key) => pairs.push([rfc3986(key), rfc3986(value)]));
  pairs.sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function formatAmzDate(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function parseRequestUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch (caught) {
    throw new S3MediaRequestError('S3 signing target URL is invalid', {
      parentError: Errors.toError(caught),
    });
  }
}

function copyToArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

async function hmacSha256(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const keyBytes = key instanceof Uint8Array ? copyToArrayBuffer(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
}

async function deriveSignature(input: ISigV4DerivationInput): Promise<string> {
  const kDate = await hmacSha256(encoder.encode(`AWS4${input.credentials.secretAccessKey}`), input.dateStamp);
  const kRegion = await hmacSha256(kDate, input.region);
  const kService = await hmacSha256(kRegion, SERVICE);
  const kSigning = await hmacSha256(kService, 'aws4_request');
  return Sha256StreamHasher.bytesToHex(new Uint8Array(await hmacSha256(kSigning, input.stringToSign)));
}

/**
 * Pure AWS SigV4 request signer, query presigner, and endpoint normalizer over Web Crypto.
 */
export class S3SigV4Signer {
  static toArrayBuffer(data: Uint8Array): ArrayBuffer {
    return copyToArrayBuffer(data);
  }

  static tryNormalizeEndpointUrl(value: string, allowHttp: boolean): TResult<string, S3MediaConfigError> {
    if (typeof value !== 'string' || !value) {
      return ErrorGate.fail(new S3MediaConfigError('S3 endpoint URL must be a non-empty string'));
    }
    let url: URL;
    try {
      url = new URL(value);
    } catch (caught) {
      return ErrorGate.fail(new S3MediaConfigError('S3 endpoint URL is malformed', {
        parentError: Errors.toError(caught),
      }));
    }
    const protocolAllowed = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
    if (!protocolAllowed || url.username || url.password || url.search || url.hash) {
      return ErrorGate.fail(new S3MediaConfigError('S3 endpoint URL violates protocol or structure constraints'));
    }
    return ErrorGate.ok(url.toString().replace(/\/?$/, '/'));
  }

  static normalizeEndpointUrl(value: string, allowHttp: boolean): string {
    const normalized = S3SigV4Signer.tryNormalizeEndpointUrl(value, allowHttp);
    if (!normalized.ok) {
      throw normalized.error;
    }
    return normalized.value;
  }

  static async signRequest(options: IS3SignRequestOptions): Promise<IS3SignedHeaders> {
    const url = parseRequestUrl(options.url);
    const region = options.region ?? S3_DEFAULT_REGION;
    const date = formatAmzDate(options.now ?? new Date());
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
    const stringToSign = [ALGORITHM, date, scope, Sha256StreamHasher.hashHex(canonicalRequest)].join('\n');
    const sig = await deriveSignature({ credentials: options.credentials, dateStamp, region, stringToSign });
    return {
      'x-amz-date': date,
      'x-amz-content-sha256': payloadHash,
      Authorization: `${ALGORITHM} Credential=${options.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
    };
  }

  static async presignUrl(options: IS3PresignUrlOptions): Promise<string> {
    const expires = Math.floor(options.expiresSeconds);
    if (!(expires > 0 && expires <= MAX_PRESIGN_SECONDS)) {
      throw new S3MediaRequestError('Presign expiration must be between 1 and MAX_PRESIGN_SECONDS', {
        details: { expiresSeconds: options.expiresSeconds, maxSeconds: MAX_PRESIGN_SECONDS },
      });
    }
    const region = options.region ?? S3_DEFAULT_REGION;
    const normalizedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      const lower = key.toLowerCase();
      if (lower !== 'host') {
        normalizedHeaders[lower] = value.trim();
      }
    }

    const url = parseRequestUrl(options.url);
    const date = formatAmzDate(options.now ?? new Date());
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
      S3_UNSIGNED_PAYLOAD,
    ].join('\n');
    const stringToSign = [ALGORITHM, date, scope, Sha256StreamHasher.hashHex(canonicalRequest)].join('\n');
    const sig = await deriveSignature({ credentials: options.credentials, dateStamp, region, stringToSign });
    url.searchParams.set('X-Amz-Signature', sig);
    return url.toString();
  }
}

/** @deprecated Use `S3SigV4Signer.normalizeEndpointUrl(...)` instead. */
export function normalizeEndpointUrl(value: string, allowHttp: boolean): string {
  return S3SigV4Signer.normalizeEndpointUrl(value, allowHttp);
}

/** @deprecated Use `S3SigV4Signer.signRequest(...)` instead. */
export function signS3Request(options: IS3SignRequestOptions): Promise<IS3SignedHeaders> {
  return S3SigV4Signer.signRequest(options);
}

/** @deprecated Use `S3SigV4Signer.presignUrl(...)` instead. */
export function presignS3Url(options: IS3PresignUrlOptions): Promise<string> {
  return S3SigV4Signer.presignUrl(options);
}
