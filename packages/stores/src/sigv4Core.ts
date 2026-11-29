import type { IS3Credentials } from './model';

// AWS SigV4 primitives shared by request signing/verification (`sigv4.ts`) and presigned URLs (`presign.ts`).
// Web Crypto, no node APIs.

export const ALGORITHM = 'AWS4-HMAC-SHA256';
// R2 style: region 'auto'; for the dev imitation all that matters is both sides computing alike
export const REGION = 'auto';
export const SERVICE = 's3';
export const MAX_SKEW_MS = 15 * 60 * 1000;

export interface IVerifiedRequest {
  readonly accessKeyId: string;
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// a view's `.slice().buffer` is NOT the view's bytes (a node Buffer slices into the shared pool):
// the bytes are copied into a fresh array whose buffer is exactly them
const bytesOf = (data: Uint8Array): ArrayBuffer => new Uint8Array(data).buffer;

export async function sha256(data: string | Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? encoder.encode(data) : bytesOf(data)));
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

// RFC 3986 as AWS reads it: unreserved A-Za-z0-9 - . _ ~; path slashes are NOT encoded
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * An object key as it goes into a URL path: every segment URI-encoded ONCE, slashes kept. A key
 * with a literal `%` (publish markers carry encodeURIComponent output in their name) or a space
 * must reach the store encoded, or the store reads a different key than the one signed.
 */
export const encodeKey = (key: string): string => key.split('/').map(rfc3986).join('/');

// The canonical URI is the path encoded exactly once (S3 does not double-encode): the URL's
// pathname is already encoded, so each segment is decoded and re-encoded the RFC 3986 way —
// the same bytes whether the caller wrote `%20` or the URL parser produced it.
export const canonicalPath = (pathname: string): string => pathname.split('/').map((s) => rfc3986(decodeURIComponent(s))).join('/');

export function canonicalQuery(searchParams: URLSearchParams): string {
  const pairs: [string, string][] = [];
  searchParams.forEach((value, key) => pairs.push([rfc3986(key), rfc3986(value)]));
  pairs.sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

export const amzDate = (at: Date): string => at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export function parseAmzDateMs(date: string): number {
  return Date.parse(date.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
}

export async function signature(
  credentials: IS3Credentials,
  dateStamp: string,
  stringToSign: string,
): Promise<string> {
  const kDate = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), dateStamp);
  const kRegion = await hmac(kDate, REGION);
  const kService = await hmac(kRegion, SERVICE);
  const kSigning = await hmac(kService, 'aws4_request');
  return hex(await hmac(kSigning, stringToSign));
}
