// Layer 2 S3 SigV4 portability invariant:
// - `REGION` is fixed to `'auto'` (defined in `sigv4Core.ts`) so one signing/verification path works
//   identically across Cloudflare R2, Garage v2, MinIO, and the local dev S3 imitation.
import {
  ALGORITHM,
  amzDate,
  canonicalPath,
  canonicalQuery,
  MAX_SKEW_MS,
  parseAmzDateMs,
  REGION,
  SERVICE,
  sha256,
  signature,
} from './sigv4Core';
import type { IVerifiedRequest } from './sigv4Core';
import type { IS3Credentials } from './model';

export { encodeKey } from './sigv4Core';
export type { IVerifiedRequest } from './sigv4Core';
export { MAX_PRESIGN_SECONDS, presignUrl, verifyPresigned } from './presign';

// AWS SigV4: ONE implementation for signing (the s3 handle) and verification (the dev worker) —
// both sides live here and cannot drift apart. The signing half is the same one that will sign
// for real R2/S3; verification against external S3 comes when a prod bucket is attached.
// Web Crypto, no node APIs.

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

  const skew = Math.abs(now.getTime() - parseAmzDateMs(date));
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
