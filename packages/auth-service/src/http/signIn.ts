import { Errors } from '@mosetta/core';
import { IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { OidcProvider } from '@mosetta/identity';
import { BROWSER_SESSION_COOKIE, IDENTITY_COOKIE_PREFIX } from '@mosetta/server-action/core';
import { BrowserSessionLocator } from '../browser/browserSessionStore';
import type { IBrowserSessionBinding, IBrowserSessionStore } from '../browser/browserSessionStore';
import { AuthCookies } from '../cookies/cookies';
import { AuthErrorBoundary } from '../errors';
import type { LocalCredentials } from '../local/localCredentials';
import { LocalSignInHttp } from '../local/localSignInHttp';
import type { VerifiedOidcPeople } from '../oidc/verifiedPeople';
import { IdentityReplies } from '../transport/transport';
import { signedOutPage, signInFailedPage } from '../ui/identityPage';
import { AuthHttpProtocol } from './httpProtocol';
import type { IIdentityRuntime } from './runtime';
import { E2eHttp } from './e2eHttp';
import { invokeUpstreamRevoke, resolveE2eSignInConfig } from './signInPolicy';
import type { IE2eSignInConfig } from './signInPolicy';

export { resolveE2eSignInConfig };
export type { IE2eSignInConfig };

interface ISignInBase {
  readonly origin: string;
  readonly home: string;
  readonly sessions: IBrowserSessionStore;
  readonly runtime: IIdentityRuntime;
  readonly revokeUpstream?: (personId: string) => Promise<void>;
  /** Operator-configured OIDC subjects or person IDs that receive 365-day browser sessions (e.g. E2E canary accounts). */
  readonly longSessionSubjects?: ReadonlySet<string>;
  /** Optional lowercase email allowlist enforced on OIDC callback (inactive when undefined). */
  readonly oidcSignInAllowlist?: ReadonlySet<string>;
  /** Stage-only E2E sign-in seam (fail-closed: disabled without secret or when audience === 'mosetta:prod'). */
  readonly e2eSignIn?: IE2eSignInConfig;
}

export interface IIdentitySignInConfig extends ISignInBase {
  readonly provider: OidcProvider;
  readonly people: Pick<VerifiedOidcPeople, 'signIn'>;
  readonly local?: never;
}

export type TIdentitySignInConfig = IIdentitySignInConfig | (ISignInBase & { readonly provider?: never; readonly local: LocalCredentials });

const attemptCookie = (state: string): string => IDENTITY_COOKIE_PREFIX + 'oidc-' + state;
const SIGN_IN_PATHS = new Set(['/start', '/login', '/callback/oidc', '/logout', '/signed-out']);

/** Interactive root sign-in. OIDC credentials stay between the provider and the trusted host. */
export class IdentitySignIn {
  private readonly selected = new WeakMap<Request, Promise<{ access: string; binding: IBrowserSessionBinding | null } | null>>();

  readonly local?: LocalSignInHttp;

  constructor(private readonly config: TIdentitySignInConfig, clientIp?: (request: Request) => string | undefined) {
    const store = config.local;
    if (store) this.local = new LocalSignInHttp({
      store, origin: config.origin, clientIp,
      complete: async (proof, target) => {
        const session = await this.completeSignIn(proof.person_id, { label: 'Browser', check: () => store.assertCurrent(proof) });
        return AuthHttpProtocol.redirect(this.returnTo(target), { status: 303, cookies: [session.cookie] });
      },
    });
  }

  private returnTo(candidate: string | null): string {
    if (!candidate || candidate.length > 4096) return this.config.home;
    try {
      const url = new URL(candidate, this.config.origin);
      const allowed = url.origin === this.config.origin && (
        url.pathname === '/authorize'
        || url.pathname === '/account'
        || url.pathname === '/account/program/edit'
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

  /** Clears the active browser session slot and revokes upstream after self-revoke in /account. */
  async revokeAccountSession(request: Request, personId: string): Promise<void> {
    const selected = await this.select(request).catch(() => null);
    if (selected?.binding) await selected.binding.revoke().catch(() => undefined);
    await invokeUpstreamRevoke(this.config.revokeUpstream, personId);
  }

  private async start(url: URL): Promise<Response> {
    if (!this.config.provider) throw new IdentityError('INVALID_CONFIG');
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
    options: {
      readonly label: string;
      readonly ttlSeconds?: number;
      readonly onInstall?: () => void;
      readonly check?: () => Promise<void>;
      readonly afterInstall?: (expiresAt: number) => Promise<void>;
    },
  ): Promise<{ readonly cookie: string; readonly expiresAt: number }> {
    const tokens = await this.config.runtime.manager.open({
      personId,
      kind: 'session',
      label: options.label,
      ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
    });
    const identifier = IdentitySecrets.random();
    options.onInstall?.();
    let slot: IBrowserSessionBinding | undefined;
    try {
      await options.check?.();
      slot = await BrowserSessionLocator.open(this.config.sessions, this.config.origin, identifier);
      IdentityReplies.value(await slot.install(tokens));
      if (options.afterInstall) await options.afterInstall(tokens.sessionExpiresAt);
    } catch (error) {
      if (options.afterInstall) await slot?.revoke().catch(() => undefined);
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
      if (!stateValid || !this.config.provider) throw new IdentityError('INVALID_SIGN_IN');
      browserToken = AuthCookies.value(request, attemptCookie(state));
      phase = 'provider';
      const signed = await this.config.provider.finish(url.searchParams, browserToken ?? '');
      if (this.config.oidcSignInAllowlist) {
        phase = 'allowlist';
        const email = signed.identity.emailVerified === true ? signed.identity.email?.trim().toLowerCase() : undefined;
        if (!email || !this.config.oidcSignInAllowlist.has(email)) {
          console.warn('Sign-in callback rejected', {
            phase,
            code: 'FORBIDDEN',
            stateValid,
            attemptCookiePresent: browserToken !== null,
            attemptCookieValid: AuthHttpProtocol.isOpaqueToken(browserToken),
          });
          const denied = signInFailedPage(
            '/start',
            'Sign-in on this environment is restricted to invited users.',
            403,
          );
          denied.headers.append('set-cookie', AuthCookies.header(attemptCookie(state), '', { maxAge: 0 }));
          return denied;
        }
      }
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

  private async logout(request: Request): Promise<Response> {
    if (request.headers.get('origin') !== this.config.origin) return new Response(null, { status: 403 });
    if (request.headers.has('authorization')) {
      await this.select(request);
      throw new IdentityError('FORBIDDEN');
    }
    const revokedPeople = new Set<string>();
    for (const cookie of new Set(AuthCookies.values(request, BROWSER_SESSION_COOKIE))) {
      if (!AuthHttpProtocol.isOpaqueToken(cookie)) continue;
      const binding = await BrowserSessionLocator.open(this.config.sessions, this.config.origin, cookie);
      const outcome = await BrowserSessionLocator.revoke(
        binding,
        this.config.revokeUpstream ? this.config.runtime.verifier : undefined,
      );
      if (outcome.revoked && outcome.personId) revokedPeople.add(outcome.personId);
    }
    for (const personId of revokedPeople) {
      await invokeUpstreamRevoke(this.config.revokeUpstream, personId);
    }
    return IdentitySignIn.redirect(this.config.origin + '/signed-out', [AuthCookies.header(BROWSER_SESSION_COOKIE, '', { maxAge: 0 })]);
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (E2eHttp.handles(url.pathname)) {
      return E2eHttp.handle(request, {
        origin: this.config.origin, config: this.config.e2eSignIn, people: this.config.runtime.people,
        complete: (id, ttlSeconds, afterInstall) => this.completeSignIn(id, { label: 'Browser (E2E)', ttlSeconds, afterInstall }),
      });
    }
    if (!SIGN_IN_PATHS.has(url.pathname)) return null;
    if (url.origin !== this.config.origin) return new Response(null, { status: 404 });
    try {
      if (this.local && url.pathname !== '/logout' && url.pathname !== '/signed-out') {
        return await this.local.handle(request, url, this.returnTo(url.searchParams.get('return')));
      }
      if (url.pathname === '/login') return new Response(null, { status: 404 });
      const method = url.pathname === '/logout' ? 'POST' : 'GET';
      if (request.method !== method) return AuthHttpProtocol.methodNotAllowed(method);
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
