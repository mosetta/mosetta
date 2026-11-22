import type { VerifiedOidcPeople } from '../oidc/verifiedPeople';
import { IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { OidcProvider } from '@mosetta/identity';
import { BROWSER_SESSION_COOKIE, IDENTITY_COOKIE_PREFIX } from '@mosetta/server-action/core';
import { cookieHeader, cookieValue, cookieValues } from '../cookies/cookies';
import { browserSession } from '../browser/browserSessionStore';
import type { IBrowserSessionBinding, IBrowserSessionNamespace } from '../browser/browserSessionStore';
import { signedOutPage, signInFailedPage } from '../ui/identityPage';
import { IdentityReplies } from '../transport/transport';
import type { IIdentityRuntime } from './runtime';

export interface IIdentitySignInConfig {
  readonly origin: string;
  readonly home: string;
  readonly provider: OidcProvider;
  readonly sessions: IBrowserSessionNamespace;
  readonly runtime: IIdentityRuntime;
  readonly people: Pick<VerifiedOidcPeople, 'signIn'>;
  readonly revokeUpstream?: (personId: string) => Promise<void>;
  /** Operator-configured OIDC subjects or person IDs that receive 365-day browser sessions (e.g. E2E canary accounts). */
  readonly longSessionSubjects?: ReadonlySet<string>;
}

const attemptCookie = (state: string): string => IDENTITY_COOKIE_PREFIX + 'oidc-' + state;

/** Interactive root sign-in. OIDC credentials stay between the provider and the trusted host. */
export class IdentitySignIn {
  private readonly selected = new WeakMap<Request, Promise<{ access: string; binding: IBrowserSessionBinding | null } | null>>();

  constructor(private readonly config: IIdentitySignInConfig) {}

  private returnTo(candidate: string | null): string {
    if (!candidate || candidate.length > 4096) return this.config.home;
    try {
      const url = new URL(candidate, this.config.origin);
      return url.origin === this.config.origin && (url.pathname === '/authorize' || url.pathname === '/account' || url.pathname === '/invite' && !url.search && !url.hash) ? url.href : this.config.home;
    } catch {
      return this.config.home;
    }
  }

  private static redirect(location: string, cookies: readonly string[] = []): Response {
    const headers = new Headers({ location, 'cache-control': 'no-store' });
    for (const cookie of cookies) headers.append('set-cookie', cookie);
    return new Response(null, { status: 302, headers });
  }

  private async held(request: Request): Promise<{ access: string; binding: IBrowserSessionBinding } | null> {
    for (const cookie of cookieValues(request, BROWSER_SESSION_COOKIE)) {
      try {
        const binding = await browserSession(this.config.sessions, this.config.origin, cookie);
        const access = IdentityReplies.value(await binding.access());
        const proof = await this.config.runtime.verifier.verify(access);
        if (proof.kind !== 'session') throw new IdentityError('INVALID_PASS');
        await this.config.runtime.identity.read(proof);
        return { access, binding };
      } catch (error) {
        if (error instanceof IdentityError && error.code === 'INVALID_PASS') continue;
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
    const cookie = cookieHeader(attemptCookie(started.state), started.browserToken,
      { maxAge: Math.max(0, started.expiresAt - Math.floor(Date.now() / 1000)) });
    return IdentitySignIn.redirect(authorize.href, [cookie]);
  }

  private async finish(request: Request, url: URL): Promise<Response> {
    let phase = 'state';
    const state = url.searchParams.get('state');
    const stateValid = !!state && /^[A-Za-z0-9_-]{43}$/.test(state);
    let browserToken: string | null = null;
    try {
      if (!stateValid) throw new IdentityError('INVALID_SIGN_IN');
      browserToken = cookieValue(request, attemptCookie(state));
      phase = 'provider';
      const signed = await this.config.provider.finish(url.searchParams, browserToken ?? '');
      phase = 'people';
      const person = await this.config.people.signIn(signed.identity);
      phase = 'session';
      const longSession = Boolean(
        this.config.longSessionSubjects?.has(person.id)
        || this.config.longSessionSubjects?.has(signed.identity.subject),
      );
      const tokens = await this.config.runtime.manager.open({
        personId: person.id,
        kind: 'session',
        label: 'Browser',
        ...(longSession ? { ttlSeconds: 365 * 86400 } : {}),
      });
      const identifier = IdentitySecrets.random();
      phase = 'browser_install';
      try {
        IdentityReplies.value(await (await browserSession(this.config.sessions, this.config.origin, identifier)).install(tokens));
      } catch (error) {
        await this.config.runtime.manager.revoke(tokens.sessionId, person.id).catch(() => undefined);
        throw error;
      }
      return IdentitySignIn.redirect(this.returnTo(signed.returnTo), [
        cookieHeader(BROWSER_SESSION_COOKIE, identifier, { maxAge: Math.max(0, tokens.sessionExpiresAt - Math.floor(Date.now() / 1000)) }),
        cookieHeader(attemptCookie(state), '', { maxAge: 0 }),
      ]);
    } catch (error) {
      console.warn('Sign-in callback rejected', { phase, code: error instanceof IdentityError ? error.code : 'IDENTITY_UNAVAILABLE',
        stateValid, attemptCookiePresent: browserToken !== null, attemptCookieValid: browserToken !== null && /^[A-Za-z0-9_-]{43}$/.test(browserToken) });
      throw error;
    }
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!['/start', '/callback/oidc', '/logout', '/signed-out'].includes(url.pathname)) return null;
    if (url.origin !== this.config.origin) return new Response(null, { status: 404 });
    const method = url.pathname === '/logout' ? 'POST' : 'GET';
    if (request.method !== method) return new Response(null, { status: 405, headers: { allow: method, 'cache-control': 'no-store' } });
    try {
      if (url.pathname === '/signed-out') return signedOutPage('/start');
      if (url.pathname === '/start') return await this.start(url);
      if (url.pathname === '/callback/oidc') return await this.finish(request, url);
      if (request.headers.get('origin') !== this.config.origin) return new Response(null, { status: 403 });
      const selected = await this.select(request);
      if (selected) {
        if (!selected.binding) throw new IdentityError('FORBIDDEN');
        const proof = await this.config.runtime.verifier.verify(selected.access);
        if (!await this.config.runtime.account.revoke(selected.access, proof.sessionId)) throw new IdentityError('INVALID_PASS');
        IdentityReplies.value(await selected.binding.revoke());
        if (this.config.revokeUpstream) {
          await this.config.revokeUpstream(proof.personId).catch(() => undefined);
        }
      }
      return IdentitySignIn.redirect(this.config.origin + '/signed-out', [cookieHeader(BROWSER_SESSION_COOKIE, '', { maxAge: 0 })]);
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return signInFailedPage('/start', failure.message, failure.status);
    }
  }
}
