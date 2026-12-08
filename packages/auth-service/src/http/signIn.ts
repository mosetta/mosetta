import { Errors } from '@mosetta/core';
import { IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { OidcProvider } from '@mosetta/identity';
import { BROWSER_SESSION_COOKIE, IDENTITY_COOKIE_PREFIX } from '@mosetta/server-action/core';
import { BrowserSessionLocator } from '../browser/browserSessionStore';
import type { IBrowserSessionBinding, IBrowserSessionStore } from '../browser/browserSessionStore';
import { AuthCookies } from '../cookies/cookies';
import { AuthErrorBoundary } from '../errors';
import type { VerifiedOidcPeople } from '../oidc/verifiedPeople';
import { IdentityReplies } from '../transport/transport';
import { signedOutPage, signInFailedPage } from '../ui/identityPage';
import { AuthHttpProtocol } from './httpProtocol';
import type { IIdentityRuntime } from './runtime';

export interface IE2eSignInConfig {
  readonly secret: string;
  readonly allowlist: ReadonlySet<string>;
  readonly audience: string;
  readonly issuer: string;
}

export interface IIdentitySignInConfig {
  readonly origin: string;
  readonly home: string;
  readonly provider: OidcProvider;
  readonly sessions: IBrowserSessionStore;
  readonly runtime: IIdentityRuntime;
  readonly people: Pick<VerifiedOidcPeople, 'signIn'>;
  readonly revokeUpstream?: (personId: string) => Promise<void>;
  /** Operator-configured OIDC subjects or person IDs that receive 365-day browser sessions (e.g. E2E canary accounts). */
  readonly longSessionSubjects?: ReadonlySet<string>;
  /** Stage-only E2E sign-in seam (fail-closed: disabled without secret or when audience === 'mosetta:prod'). */
  readonly e2eSignIn?: IE2eSignInConfig;
}

const attemptCookie = (state: string): string => IDENTITY_COOKIE_PREFIX + 'oidc-' + state;
const SIGN_IN_PATHS = new Set(['/start', '/callback/oidc', '/logout', '/signed-out', '/e2e/sign-in']);
const E2E_SESSION_TTL_SECONDS = 3600;
const E2E_SECRET_MIN_LEN = 32;
const textEncoder = new TextEncoder();

function constantTimeEqual(a: string, b: string): boolean {
  const ab = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** Builds fail-closed stage-only E2E sign-in config (undefined on prod or missing secret). */
export function resolveE2eSignInConfig(input: {
  readonly secret: string | undefined;
  readonly allowlist: string | undefined;
  readonly audience: string;
  readonly issuer: string;
}): IE2eSignInConfig | undefined {
  const trimmed = input.secret?.trim() ?? '';
  if (trimmed.length < E2E_SECRET_MIN_LEN || input.audience === 'mosetta:prod') return undefined;
  const allowlist = new Set(
    (input.allowlist ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean).slice(0, 64),
  );
  return { secret: trimmed, allowlist, audience: input.audience, issuer: input.issuer };
}

/** Interactive root sign-in. OIDC credentials stay between the provider and the trusted host. */
export class IdentitySignIn {
  private readonly selected = new WeakMap<Request, Promise<{ access: string; binding: IBrowserSessionBinding | null } | null>>();

  constructor(private readonly config: IIdentitySignInConfig) {}

  private returnTo(candidate: string | null): string {
    if (!candidate || candidate.length > 4096) return this.config.home;
    try {
      const url = new URL(candidate, this.config.origin);
      const allowed = url.origin === this.config.origin && (
        url.pathname === '/authorize'
        || url.pathname === '/account'
        || (url.pathname === '/invite' && !url.search && !url.hash)
      );
      return allowed ? url.href : this.config.home;
    } catch {
      // safe: malformed return URL falls back to the configured home origin
      return this.config.home;
    }
  }

  private static redirect(location: string, cookies: readonly string[] = []): Response {
    return AuthHttpProtocol.redirect(location, { status: 302, cookies, referrerPolicy: null });
  }

  private async held(request: Request): Promise<{ access: string; binding: IBrowserSessionBinding } | null> {
    for (const cookie of AuthCookies.values(request, BROWSER_SESSION_COOKIE)) {
      try {
        const binding = await BrowserSessionLocator.open(this.config.sessions, this.config.origin, cookie);
        const access = IdentityReplies.value(await binding.access());
        const proof = await this.config.runtime.verifier.verify(access);
        if (proof.kind !== 'session') throw new IdentityError('INVALID_PASS');
        await this.config.runtime.identity.read(proof);
        return { access, binding };
      } catch (error) {
        if (AuthErrorBoundary.isCode(error, 'INVALID_PASS')) continue;
        throw error;
      }
    }
    return null;
  }

  private select(request: Request): Promise<{ access: string; binding: IBrowserSessionBinding | null } | null> {
    let selected = this.selected.get(request);
    if (!selected) {
      selected = (async () => {
        const authorization = request.headers.get('authorization');
        if (authorization !== null) {
          const match = /^Bearer[ \t]+([A-Za-z0-9_.-]+)$/i.exec(authorization);
          if (!match || match[1].length > 16_384) throw new IdentityError('INVALID_PASS');
          const proof = await this.config.runtime.verifier.verify(match[1]);
          if (proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
          await this.config.runtime.identity.read(proof);
          return { access: match[1], binding: null };
        }
        return this.held(request);
      })();
      this.selected.set(request, selected);
    }
    return selected;
  }

  /** Trusted authorization flow only; one event freezes the actual selected credential. */
  async access(request: Request): Promise<string | null> {
    return (await this.select(request))?.access ?? null;
  }

  /** Private UI flow requires that same selected global browser session. */
  async accountBrowser(request: Request): Promise<IBrowserSessionBinding | null> {
    const selected = await this.select(request);
    if (selected && !selected.binding) throw new IdentityError('FORBIDDEN');
    return selected?.binding ?? null;
  }

  private async start(url: URL): Promise<Response> {
    const started = await this.config.provider.begin(this.config.origin + '/callback/oidc', this.returnTo(url.searchParams.get('return')));
    // Reaching /start means there is no active Mosetta session (first visit, expired, or after Sign out).
    // Ask the upstream OIDC provider to show its sign-in screen so switching accounts works after Sign out.
    const authorize = new URL(started.url);
    authorize.searchParams.set('prompt', 'login');
    const maxAge = Math.max(0, started.expiresAt - Math.floor(Date.now() / 1000));
    const cookie = AuthCookies.header(attemptCookie(started.state), started.browserToken, { maxAge });
    return IdentitySignIn.redirect(authorize.href, [cookie]);
  }

  private async completeSignIn(
    personId: string,
    options: { readonly label: string; readonly ttlSeconds?: number; readonly onInstall?: () => void },
  ): Promise<{ readonly cookie: string; readonly expiresAt: number }> {
    const tokens = await this.config.runtime.manager.open({
      personId,
      kind: 'session',
      label: options.label,
      ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
    });
    const identifier = IdentitySecrets.random();
    options.onInstall?.();
    try {
      const slot = await BrowserSessionLocator.open(this.config.sessions, this.config.origin, identifier);
      IdentityReplies.value(await slot.install(tokens));
    } catch (error) {
      await this.config.runtime.manager.revoke(tokens.sessionId, personId).catch(() => undefined);
      throw error;
    }
    const maxAge = Math.max(0, tokens.sessionExpiresAt - Math.floor(Date.now() / 1000));
    return {
      cookie: AuthCookies.header(BROWSER_SESSION_COOKIE, identifier, { maxAge }),
      expiresAt: tokens.sessionExpiresAt,
    };
  }

  private async finish(request: Request, url: URL): Promise<Response> {
    let phase = 'state';
    const state = url.searchParams.get('state');
    const stateValid = AuthHttpProtocol.isOpaqueToken(state);
    let browserToken: string | null = null;
    try {
      if (!stateValid) throw new IdentityError('INVALID_SIGN_IN');
      browserToken = AuthCookies.value(request, attemptCookie(state));
      phase = 'provider';
      const signed = await this.config.provider.finish(url.searchParams, browserToken ?? '');
      phase = 'people';
      const person = await this.config.people.signIn(signed.identity);
      phase = 'session';
      const longSession = Boolean(
        this.config.longSessionSubjects?.has(person.id)
        || this.config.longSessionSubjects?.has(signed.identity.subject),
      );
      const completed = await this.completeSignIn(person.id, {
        label: 'Browser',
        ...(longSession ? { ttlSeconds: 365 * 86400 } : {}),
        onInstall: () => {
          phase = 'browser_install';
        },
      });
      return IdentitySignIn.redirect(this.returnTo(signed.returnTo), [
        completed.cookie,
        AuthCookies.header(attemptCookie(state), '', { maxAge: 0 }),
      ]);
    } catch (error) {
      console.warn('Sign-in callback rejected', {
        phase,
        code: error instanceof IdentityError ? error.code : 'IDENTITY_UNAVAILABLE',
        stateValid,
        attemptCookiePresent: browserToken !== null,
        attemptCookieValid: AuthHttpProtocol.isOpaqueToken(browserToken),
      });
      throw error;
    }
  }

  private static e2eError(status: number, code: string): Response {
    return Response.json({ error: { code } }, { status, headers: { 'cache-control': 'no-store' } });
  }

  private static async parseE2eBody(request: Request): Promise<{ email: string; subject: string; login: string } | null> {
    let raw: { email?: unknown; name?: unknown; subject?: unknown };
    try {
      raw = (await request.json()) as { email?: unknown; name?: unknown; subject?: unknown };
    } catch {
      // safe: malformed JSON body is rejected with HTTP 400 INVALID_REQUEST
      return null;
    }
    const email = typeof raw.email === 'string' ? raw.email.trim().toLowerCase() : '';
    const subject = typeof raw.subject === 'string' && raw.subject.trim() ? raw.subject.trim() : `e2e:${email}`;
    const login = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : email;
    return { email, subject, login };
  }

  private async e2eSignIn(request: Request): Promise<Response> {
    const e2e = this.config.e2eSignIn;
    if (!e2e || e2e.secret.length < E2E_SECRET_MIN_LEN || e2e.audience === 'mosetta:prod') {
      return new Response(null, { status: 404 });
    }
    if (request.method !== 'POST') return AuthHttpProtocol.methodNotAllowed('POST');
    const match = /^Bearer[ \t]+(\S+)$/i.exec(request.headers.get('authorization') ?? '');
    if (!match || !constantTimeEqual(match[1], e2e.secret)) return IdentitySignIn.e2eError(403, 'FORBIDDEN');
    const parsed = await IdentitySignIn.parseE2eBody(request);
    if (!parsed) return IdentitySignIn.e2eError(400, 'INVALID_REQUEST');
    if (!parsed.email || !e2e.allowlist.has(parsed.email)) return IdentitySignIn.e2eError(403, 'FORBIDDEN');
    const person = await this.config.runtime.people.signIn({ issuer: e2e.issuer, subject: parsed.subject, login: parsed.login });
    const completed = await this.completeSignIn(person.id, { label: 'Browser (E2E)', ttlSeconds: E2E_SESSION_TTL_SECONDS });
    return Response.json(
      { ok: true, personId: person.id, email: parsed.email, expiresAt: completed.expiresAt },
      { status: 200, headers: { 'cache-control': 'no-store', 'set-cookie': completed.cookie } },
    );
  }

  private async logout(request: Request): Promise<Response> {
    if (request.headers.get('origin') !== this.config.origin) return new Response(null, { status: 403 });
    if (request.headers.has('authorization')) {
      await this.select(request);
      throw new IdentityError('FORBIDDEN');
    }
    for (const cookie of AuthCookies.values(request, BROWSER_SESSION_COOKIE)) {
      if (!AuthHttpProtocol.isOpaqueToken(cookie)) continue;
      const binding = await BrowserSessionLocator.open(this.config.sessions, this.config.origin, cookie);
      let personId: string | undefined;
      if (this.config.revokeUpstream) {
        const access = await binding.access().catch(() => null);
        if (access?.ok) personId = (await this.config.runtime.verifier.verify(access.value).catch(() => null))?.personId;
      }
      // The slot owns its family even when the previous refresh has an unknown outcome.
      if (!IdentityReplies.value(await binding.revoke())) continue;
      if (personId) await this.config.revokeUpstream!(personId).catch(() => undefined);
      break;
    }
    return IdentitySignIn.redirect(this.config.origin + '/signed-out', [AuthCookies.header(BROWSER_SESSION_COOKIE, '', { maxAge: 0 })]);
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!SIGN_IN_PATHS.has(url.pathname)) return null;
    if (url.origin !== this.config.origin) return new Response(null, { status: 404 });
    if (url.pathname === '/e2e/sign-in') return this.e2eSignIn(request);
    const method = url.pathname === '/logout' ? 'POST' : 'GET';
    if (request.method !== method) return AuthHttpProtocol.methodNotAllowed(method);
    try {
      if (url.pathname === '/signed-out') return signedOutPage('/start');
      if (url.pathname === '/start') return await this.start(url);
      if (url.pathname === '/callback/oidc') return await this.finish(request, url);
      return await this.logout(request);
    } catch (error) {
      const failure = AuthErrorBoundary.toFailure(Errors.toError(error));
      return signInFailedPage('/start', failure.message, failure.status);
    }
  }
}
