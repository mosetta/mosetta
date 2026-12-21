import { IdentityError } from '@mosetta/identity';
import type { SqlRegistry } from '@mosetta/tenancy';
import type { E2ePool } from './e2ePool';
import { AuthHttpProtocol } from './httpProtocol';
import { constantTimeEqual, E2E_SECRET_MIN_LEN, isPoolStage, parseE2eBody } from './signInPolicy';
import type { IE2eSignInConfig } from './signInPolicy';

const SIGN_IN = '/e2e/sign-in';
const ACQUIRE = '/e2e/pool/acquire';
const RELEASE = '/e2e/pool/release';
const ROTATE = '/e2e/pool/rotate';
const E2E_SESSION_TTL_SECONDS = 3600;
const PATHS = new Set([SIGN_IN, ACQUIRE, RELEASE, ROTATE]);

interface IE2eDependencies {
  readonly origin: string;
  readonly config?: IE2eSignInConfig;
  readonly people: Pick<SqlRegistry, 'signIn'>;
  complete(id: string, ttlSeconds: number, afterInstall?: (expiresAt: number) => Promise<void>):
  Promise<{ cookie: string; expiresAt: number }>;
}

const hidden = () => new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
const refusal = (status: number, code: string) => AuthHttpProtocol.json(status, { error: { code } });
const forbidden = () => refusal(403, 'FORBIDDEN');
const invalid = () => refusal(400, 'INVALID_REQUEST');

function enabled(config: IE2eSignInConfig | undefined): config is IE2eSignInConfig {
  return !!config && config.secret.length >= E2E_SECRET_MIN_LEN && config.audience !== 'mosetta:prod';
}

function authorized(request: Request, secret: string): boolean {
  const match = /^Bearer[ \t]+(\S+)$/i.exec(request.headers.get('authorization') ?? '');
  return !!match && constantTimeEqual(match[1], secret);
}

function validLease(lease: unknown): lease is string {
  return typeof lease === 'string' && /^[a-f0-9]{64}$/.test(lease);
}

/** Only an authenticated stage operator can manage or sign in with a leased pair. */
export class E2eHttp {
  static handles(pathname: string): boolean {
    return PATHS.has(pathname);
  }

  static async handle(request: Request, deps: IE2eDependencies): Promise<Response> {
    const { config, origin } = deps;
    const url = new URL(request.url);
    if (!enabled(config) || url.origin !== origin) return hidden();
    if (url.pathname !== SIGN_IN && !isPoolStage(config, origin)) return hidden();
    if (request.method !== 'POST') return AuthHttpProtocol.methodNotAllowed('POST');
    if (!authorized(request, config.secret)) return forbidden();
    if (url.search) return invalid();
    const body = await parseE2eBody(request);
    if (!body) return invalid();
    try {
      if (url.pathname === SIGN_IN && Object.hasOwn(body, 'email')) return await E2eHttp.signIn(body, config, deps);
      return await E2eHttp.pooled(url.pathname, body, config, deps);
    } catch (error) {
      // safe: never return database errors, lease details or credentials to a caller.
      if (error instanceof IdentityError && error.code === 'FORBIDDEN') return forbidden();
      return refusal(503, 'IDENTITY_UNAVAILABLE');
    }
  }

  private static async signIn(body: Record<string, unknown>, config: IE2eSignInConfig, deps: IE2eDependencies): Promise<Response> {
    // Legacy callers may only select a configured email. Never accept a raw provider subject.
    if (Object.keys(body).length !== 1 || typeof body.email !== 'string') return invalid();
    const email = body.email.trim().toLowerCase();
    if (!email || !config.allowlist.has(email)) return forbidden();
    const person = await deps.people.signIn({ issuer: config.issuer, subject: 'e2e:' + email, login: email });
    const completed = await deps.complete(person.id, E2E_SESSION_TTL_SECONDS);
    return AuthHttpProtocol.json(200, {
      ok: true, personId: person.id, email, expiresAt: completed.expiresAt,
    }, { 'set-cookie': completed.cookie });
  }

  private static async pooled(...[path, body, config, deps]: [
    string, Record<string, unknown>, IE2eSignInConfig, IE2eDependencies,
  ]): Promise<Response> {
    const pool = config.pool;
    if (!pool || !isPoolStage(config, deps.origin)) return hidden();
    const size = Object.keys(body).length;
    if (path === ACQUIRE || path === ROTATE) {
      if (size !== 0) return invalid();
      if (path === ROTATE) return AuthHttpProtocol.json(200, await pool.rotate());
      const pair = await pool.acquire();
      return pair ? AuthHttpProtocol.json(200, pair) : refusal(409, 'POOL_EMPTY');
    }

    const { lease } = body;
    if (!validLease(lease)) return forbidden();
    if (path === RELEASE) {
      if (size !== 1) return invalid();
      return await pool.release(lease) ? AuthHttpProtocol.json(200, { ok: true }) : forbidden();
    }

    if (path !== SIGN_IN || size !== 2) return invalid();
    return E2eHttp.leasedSession(lease, body.role, pool, deps);
  }

  private static async leasedSession(...[lease, role, pool, deps]: [
    string, unknown, E2ePool, IE2eDependencies,
  ]): Promise<Response> {
    if (role !== 'owner' && role !== 'editor') return invalid();
    const session = await pool.session(lease, role);
    if (!session) return forbidden();
    const personId = session.id;
    const ttlSeconds = Math.min(E2E_SESSION_TTL_SECONDS, Math.floor((session.expiresAt - Date.now()) / 1000));
    if (ttlSeconds < 1) return forbidden();
    const completed = await deps.complete(personId, ttlSeconds, async (expiresAt) => {
      // A release can commit during session creation. Discard the slot before exposing its cookie.
      if (expiresAt * 1000 > session.expiresAt || await pool.person(lease, role) !== personId) {
        throw new IdentityError('FORBIDDEN');
      }
    });
    return AuthHttpProtocol.json(200, {
      ok: true, personId, expiresAt: completed.expiresAt,
    }, { 'set-cookie': completed.cookie });
  }
}
