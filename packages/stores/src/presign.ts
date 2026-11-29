import { StorePresignError } from './errors';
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

const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

/** the longest a presigned address stays good for (AWS allows a week; nothing here needs it) */
export const MAX_PRESIGN_SECONDS = 60 * 60;

async function presignedSignature(opts: {
  method: string;
  url: URL; // the query WITHOUT X-Amz-Signature
  credentials: IS3Credentials;
  headers: Readonly<Record<string, string>>; // lowercase names, host excluded
  date: string;
}): Promise<{ signedHeaders: string; signature: string }> {
  const names = ['host', ...Object.keys(opts.headers)].sort();
  const valueOf = (name: string): string => (name === 'host' ? opts.url.host : opts.headers[name].trim());
  const canonicalHeaders = names.map((name) => `${name}:${valueOf(name)}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    opts.method.toUpperCase(),
    canonicalPath(opts.url.pathname),
    canonicalQuery(opts.url.searchParams),
    canonicalHeaders,
    signedHeaders,
    UNSIGNED_PAYLOAD,
  ].join('\n');
  const dateStamp = opts.date.slice(0, 8);
  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = [ALGORITHM, opts.date, scope, await sha256(canonicalRequest)].join('\n');
  return { signedHeaders, signature: await signature(opts.credentials, dateStamp, stringToSign) };
}

/**
 * A PRESIGNED address: whoever holds it may send this one request — this method, this key — for
 * `expiresSeconds`, and only with the headers signed here, at exactly these values (a browser
 * uploading a file cannot swap its content type or its size). The body is not signed: the
 * sender streams it straight to the store.
 */
export async function presignUrl(opts: {
  method: string;
  url: string;
  credentials: IS3Credentials;
  /** header name → the exact value the request must carry */
  headers?: Readonly<Record<string, string>>;
  expiresSeconds: number;
  now?: Date;
}): Promise<string> {
  const expires = Math.floor(opts.expiresSeconds);
  if (!(expires > 0 && expires <= MAX_PRESIGN_SECONDS)) throw new StorePresignError(opts.expiresSeconds, MAX_PRESIGN_SECONDS);
  const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  delete headers.host;
  const url = new URL(opts.url);
  const date = amzDate(opts.now ?? new Date());
  url.searchParams.set('X-Amz-Algorithm', ALGORITHM);
  url.searchParams.set('X-Amz-Credential', `${opts.credentials.accessKeyId}/${date.slice(0, 8)}/${REGION}/${SERVICE}/aws4_request`);
  url.searchParams.set('X-Amz-Date', date);
  url.searchParams.set('X-Amz-Expires', String(expires));
  url.searchParams.set('X-Amz-SignedHeaders', ['host', ...Object.keys(headers)].sort().join(';'));
  const { signature: sig } = await presignedSignature({ method: opts.method, url, credentials: opts.credentials, headers, date });
  url.searchParams.set('X-Amz-Signature', sig);
  return url.toString();
}

interface IParsedPresignedQuery {
  readonly accessKeyId: string;
  readonly date: string;
  readonly signedHeaders: string;
  readonly given: string;
}

function parsePresignedQuery(url: URL, now: Date): IParsedPresignedQuery | null {
  const q = url.searchParams;
  const credential = /^([^/]+)\/(\d{8})\/auto\/s3\/aws4_request$/.exec(q.get('X-Amz-Credential') ?? '');
  const date = q.get('X-Amz-Date') ?? '';
  const expires = Number(q.get('X-Amz-Expires'));
  const signedHeaders = q.get('X-Amz-SignedHeaders') ?? '';
  const given = q.get('X-Amz-Signature') ?? '';
  if (q.get('X-Amz-Algorithm') !== ALGORITHM || !credential || !date.startsWith(credential[2]) || !/^[0-9a-f]{64}$/.test(given)) return null;
  if (!(expires > 0 && expires <= MAX_PRESIGN_SECONDS)) return null;
  const signedAt = parseAmzDateMs(date);
  if (!(now.getTime() >= signedAt - MAX_SKEW_MS && now.getTime() <= signedAt + expires * 1000)) return null;
  return { accessKeyId: credential[1], date, signedHeaders, given };
}

function extractSignedHeaders(request: Request, signedHeaders: string): Record<string, string> | null {
  const names = signedHeaders.split(';');
  if (!names.includes('host')) return null;
  const headers: Record<string, string> = {};
  for (const name of names) {
    if (name === 'host') continue;
    const value = request.headers.get(name);
    if (value === null) return null;
    headers[name] = value;
  }
  return headers;
}

/**
 * Verifies a presigned request (the dev store's side): a known key, inside its expiry, and every
 * signed header present at the value signed. `null` — refused.
 */
export async function verifyPresigned(
  request: Request,
  lookup: (accessKeyId: string) => string | null,
  now: Date = new Date(),
): Promise<IVerifiedRequest | null> {
  const url = new URL(request.url);
  const parsed = parsePresignedQuery(url, now);
  if (!parsed) return null;
  const secret = lookup(parsed.accessKeyId);
  if (!secret) return null;
  const headers = extractSignedHeaders(request, parsed.signedHeaders);
  if (!headers) return null;
  const unsigned = new URL(url);
  unsigned.searchParams.delete('X-Amz-Signature');
  const { signature: expected } = await presignedSignature({
    method: request.method,
    url: unsigned,
    credentials: { accessKeyId: parsed.accessKeyId, secretAccessKey: secret },
    headers,
    date: parsed.date,
  });
  return expected === parsed.given ? { accessKeyId: parsed.accessKeyId } : null;
}
