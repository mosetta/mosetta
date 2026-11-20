import { IdentityError } from '@mosetta/identity';

export const INTERNAL_SECRET_HEADER = 'x-mosetta-internal-secret';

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
      throw new Error('invalid base url');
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
