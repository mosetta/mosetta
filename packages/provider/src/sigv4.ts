import type { IS3Credentials } from './model';

// AWS SigV4: ONE implementation for signing (the s3 handle) and verification (the dev worker) —
// both sides live here and cannot drift apart. The signing half is the same one that will sign
// for real R2/S3; verification against external S3 comes when a prod bucket is attached.
// Web Crypto, no node APIs.

const ALGORITHM = 'AWS4-HMAC-SHA256';
// R2 style: region 'auto'; for the dev imitation all that matters is both sides computing alike
const REGION = 'auto';
const SERVICE = 's3';
const MAX_SKEW_MS = 15 * 60 * 1000;

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// a view's `.slice().buffer` is NOT the view's bytes (a node Buffer slices into the shared pool):
// the bytes are copied into a fresh array whose buffer is exactly them
const bytesOf = (data: Uint8Array): ArrayBuffer => new Uint8Array(data).buffer;

async function sha256(data: string | Uint8Array): Promise<string> {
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
const canonicalPath = (pathname: string): string => pathname.split('/').map((s) => rfc3986(decodeURIComponent(s))).join('/');

function canonicalQuery(searchParams: URLSearchParams): string {
  const pairs: [string, string][] = [];
  searchParams.forEach((value, key) => pairs.push([rfc3986(key), rfc3986(value)]));
  pairs.sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

const amzDate = (at: Date): string => at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

async function signature(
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

// sign the minimum the server must verify; arbitrary headers (If-None-Match) stay out of the
// signature — the spec allows this
const SIGNED_HEADERS = 'host;x-amz-content-sha256;x-amz-date';

async function computeSignature(opts: {
  method: string;
  url: URL;
  credentials: IS3Credentials;
  payloadHash: string;
  date: string; // amz format yyyymmddThhmmssZ
}): Promise<string> {
  const dateStamp = opts.date.slice(0, 8);
  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const canonicalHeaders = `host:${opts.url.host}\nx-amz-content-sha256:${opts.payloadHash}\nx-amz-date:${opts.date}\n`;
  const canonicalRequest = [
    opts.method.toUpperCase(),
    canonicalPath(opts.url.pathname),
    canonicalQuery(opts.url.searchParams),
    canonicalHeaders,
    SIGNED_HEADERS,
    opts.payloadHash,
  ].join('\n');
  const stringToSign = [ALGORITHM, opts.date, scope, await sha256(canonicalRequest)].join('\n');
  return signature(opts.credentials, dateStamp, stringToSign);
}

export interface ISignedHeaders {
  readonly 'x-amz-date': string;
  readonly 'x-amz-content-sha256': string;
  readonly Authorization: string;
}

/** headers of a signed request; body is absent for GET/DELETE (empty-body hash) */
export async function signRequest(opts: {
  method: string;
  url: string;
  credentials: IS3Credentials;
  body?: string | Uint8Array;
  now?: Date;
}): Promise<ISignedHeaders> {
  const url = new URL(opts.url);
  const date = amzDate(opts.now ?? new Date());
  const payloadHash = await sha256(opts.body ?? '');
  const sig = await computeSignature({ method: opts.method, url, credentials: opts.credentials, payloadHash, date });
  const scope = `${date.slice(0, 8)}/${REGION}/${SERVICE}/aws4_request`;
  return {
    'x-amz-date': date,
    'x-amz-content-sha256': payloadHash,
    Authorization: `${ALGORITHM} Credential=${opts.credentials.accessKeyId}/${scope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${sig}`,
  };
}

export interface IVerifiedRequest {
  readonly accessKeyId: string;
}

/**
 * Verifies an incoming request's signature. `lookup` returns the secret for an accessKeyId (or
 * null — unknown key). `null` — the request fails: missing/broken signature, foreign key, body
 * not matching the claimed hash, or time outside the ±15 minute window.
 */
export async function verifyRequest(
  request: Request,
  lookup: (accessKeyId: string) => string | null,
  now: Date = new Date(),
): Promise<IVerifiedRequest | null> {
  const auth = request.headers.get('authorization') ?? '';
  const match = new RegExp(
    `^${ALGORITHM} Credential=([^/]+)/(\\d{8})/${REGION}/${SERVICE}/aws4_request, SignedHeaders=${SIGNED_HEADERS}, Signature=([0-9a-f]{64})$`,
  ).exec(auth);
  const date = request.headers.get('x-amz-date');
  const claimedHash = request.headers.get('x-amz-content-sha256');
  if (!match || !date || !claimedHash || !date.startsWith(match[2])) return null;

  const skew = Math.abs(now.getTime() - Date.parse(
    date.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'),
  ));
  if (!(skew <= MAX_SKEW_MS)) return null; // NaN fails too

  const secret = lookup(match[1]);
  if (!secret) return null;

  // the body must match the claimed hash — otherwise the signature is "portable" to another payload
  // the RAW bytes: a picture is not text, and re-encoding it as text would hash something else
  const body = request.method === 'GET' || request.method === 'HEAD' ? '' : new Uint8Array(await request.clone().arrayBuffer());
  if ((await sha256(body)) !== claimedHash) return null;

  const expected = await computeSignature({
    method: request.method,
    url: new URL(request.url),
    credentials: { accessKeyId: match[1], secretAccessKey: secret },
    payloadHash: claimedHash,
    date,
  });
  return expected === match[3] ? { accessKeyId: match[1] } : null;
}
