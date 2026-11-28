import { IdentityError } from '@mosetta/identity';

const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const BEARER_HEADER_PATTERN = /^Bearer ([^\s]+)$/i;

export interface IAuthRedirectOptions {
  readonly status?: 302 | 303;
  readonly cookies?: readonly string[];
  readonly referrerPolicy?: string | null;
}

/** Shared HTTP, opaque-token, and query-validation helpers used across auth-service handlers. */
export class AuthHttpProtocol {
  static isOpaqueToken(value: unknown): value is string {
    return typeof value === 'string' && OPAQUE_TOKEN_PATTERN.test(value);
  }

  static redirect(location: string, options: IAuthRedirectOptions = {}): Response {
    const headers = new Headers({ location, 'cache-control': 'no-store' });
    const referrerPolicy = options.referrerPolicy === undefined ? 'no-referrer' : options.referrerPolicy;
    if (referrerPolicy !== null) {
      headers.set('referrer-policy', referrerPolicy);
    }
    for (const cookie of options.cookies ?? []) {
      headers.append('set-cookie', cookie);
    }
    return new Response(null, { status: options.status ?? 302, headers });
  }

  static json(status: number, body: unknown, extraHeaders?: Readonly<Record<string, string>>): Response {
    return Response.json(body, {
      status,
      headers: {
        'cache-control': 'no-store',
        ...extraHeaders,
      },
    });
  }

  static methodNotAllowed(allow: string, extraHeaders?: Readonly<Record<string, string>>): Response {
    return new Response(null, {
      status: 405,
      headers: {
        allow,
        'cache-control': 'no-store',
        ...extraHeaders,
      },
    });
  }

  static hasUniqueKeys(query: URLSearchParams, allowed?: ReadonlySet<string>): boolean {
    for (const key of query.keys()) {
      if (query.getAll(key).length !== 1) return false;
      if (allowed && !allowed.has(key)) return false;
    }
    return true;
  }

  static extractBearerToken(request: Request): string | null {
    if (!request.headers.has('authorization')) return null;
    const match = BEARER_HEADER_PATTERN.exec(request.headers.get('authorization') ?? '');
    if (!match) throw new IdentityError('INVALID_PASS');
    return match[1];
  }
}
