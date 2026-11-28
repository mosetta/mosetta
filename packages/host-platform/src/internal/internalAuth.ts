import { IdentityError } from '@mosetta/identity';
import type { TIdentityErrorCode } from '@mosetta/identity';

export type TIdentityReply<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: TIdentityErrorCode };

/** An explicit data envelope preserves safe error codes across transport boundaries. */
export class IdentityReplies {
  static async capture<T>(read: () => Promise<T>): Promise<TIdentityReply<T>> {
    try {
      return { ok: true, value: await read() };
    } catch (error) {
      // safe: transport boundary converts thrown errors into a typed error-code envelope
      return { ok: false, code: error instanceof IdentityError ? error.code : 'IDENTITY_UNAVAILABLE' };
    }
  }

  static value<T>(reply: TIdentityReply<T>): T {
    if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean') throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (reply.ok) return reply.value;
    throw IdentityError.fromCode(reply.code);
  }
}

export function identityFailureResponse(error: unknown): Response {
  const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  return new Response(JSON.stringify({ error: { code: failure.code, message: failure.message } }), {
    status: failure.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export const INTERNAL_SECRET_HEADER = 'x-mosetta-internal-secret';
export const INTERNAL_PROPS_HEADER = 'x-mosetta-internal-props';
export const INTERNAL_URL_HEADER = 'x-mosetta-internal-url';
/** Public share-link path for preview tokens minted by a host's gate keeper. */
export const PREVIEW_SHARE_PATH = '/__mosetta__/preview/share';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeInternalProps(value: unknown): string {
  const bytes = textEncoder.encode(JSON.stringify(value));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeInternalProps<T>(header: string | null): T | null {
  if (!header || header.length > 65_536) return null;
  try {
    const padded = header.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (header.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return JSON.parse(textDecoder.decode(bytes)) as T;
  } catch {
    // fallback: malformed base64url or JSON header decodes to null
    return null;
  }
}

export function stripInternalHeaders(request: Request): Request {
  if (
    !request.headers.has(INTERNAL_SECRET_HEADER)
    && !request.headers.has(INTERNAL_PROPS_HEADER)
    && !request.headers.has(INTERNAL_URL_HEADER)
  ) return request;
  const headers = new Headers(request.headers);
  headers.delete(INTERNAL_SECRET_HEADER);
  headers.delete(INTERNAL_PROPS_HEADER);
  headers.delete(INTERNAL_URL_HEADER);
  return new Request(request, { headers });
}

export interface IHttpFetcher {
  fetch(request: Request): Promise<Response>;
}

export type TInternalFetch = typeof fetch | IHttpFetcher;

export function normalizeInternalSecret(secret: string | undefined): string {
  const value = typeof secret === 'string' ? secret.trim() : '';
  if (!value || value.length > 4096 || /[\r\n]/.test(value)) throw new IdentityError('INVALID_CONFIG');
  return value;
}

export function normalizeBaseUrl(baseUrl: string | undefined): string {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new IdentityError('INVALID_CONFIG');
  try {
    const url = new URL(baseUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new IdentityError('INVALID_CONFIG');
    }
    return url.origin;
  } catch {
    throw new IdentityError('INVALID_CONFIG');
  }
}

export function asFetch(transport: TInternalFetch): (request: Request) => Promise<Response> {
  if (typeof transport === 'function') return (request) => transport(request);
  return (request) => transport.fetch(request);
}

/** Constant-time equality over UTF-8 byte sequences (avoids short-circuit timing leaks). */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const max = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < max; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

/** Mandatory shared-secret guard for /internal/* HTTP endpoints across all infrastructures. */
export class InternalSecretGuard {
  private readonly expected: string | null;

  constructor(secret: string | undefined) {
    const trimmed = typeof secret === 'string' ? secret.trim() : '';
    this.expected = trimmed && trimmed.length <= 4096 && !/[\r\n]/.test(trimmed) ? trimmed : null;
  }

  get configured(): boolean {
    return this.expected !== null;
  }

  matches(request: Request): boolean {
    if (!this.expected) return false;
    const presented = request.headers.get(INTERNAL_SECRET_HEADER);
    return Boolean(presented && constantTimeEqual(presented, this.expected));
  }

  /** Returns null when authorized, or a fail-closed 401/503 Response when rejected. */
  check(request: Request): Response | null {
    if (!this.expected) {
      return Response.json({ error: { code: 'INVALID_CONFIG', message: 'Internal authentication secret is not configured.' } }, {
        status: 503, headers: { 'cache-control': 'no-store' },
      });
    }
    const presented = request.headers.get(INTERNAL_SECRET_HEADER);
    if (!presented || !constantTimeEqual(presented, this.expected)) {
      return Response.json({ error: { code: 'INVALID_PASS', message: 'Internal request authentication failed.' } }, {
        status: 401, headers: { 'cache-control': 'no-store' },
      });
    }
    return null;
  }
}
