import { IdentityError, IdentityRedirects } from '@mosetta/identity';
import { BROWSER_SESSION_COOKIE, IDENTITY_COOKIE_PREFIX } from '@mosetta/server-action/core';
import { cookieHeader, cookieValue, cookieValues } from '../cookies/cookies';
import { signedOutPage, signInFailedPage } from '../ui/identityPage';
import { IdentityReplies } from '../transport/transport';
import type { IIdentityServiceBinding } from '../transport/transport';

export const BROWSER_IDENTITY_PATH = '/__mosetta__/identity';
const loginCookie = (state: string) => IDENTITY_COOKIE_PREFIX + 'login-' + state;

export interface IIdentityBrowserHost {
  readonly origin: string;
  readonly projectId?: string;
  readonly authority: IIdentityServiceBinding;
}

/** First-party browser entry: the host receives only an opaque cookie and safe return metadata. */
export class IdentityBrowserHttp {
  constructor(private readonly config: IIdentityBrowserHost) {
    if (!IdentityRedirects.valid(config.origin) || new URL(config.origin).origin !== config.origin) throw new IdentityError('INVALID_CONFIG');
  }

  private safeReturn(value: string | null): string | null {
    if (!value || value.length > 4096) return null;
    try {
      const back = new URL(value, this.config.origin);
      return back.origin === this.config.origin && !back.pathname.startsWith(BROWSER_IDENTITY_PATH + '/')
        ? back.pathname + back.search + back.hash : null;
    } catch {
      return null;
    }
  }

  private returnTo(value: string | null): string {
    return this.safeReturn(value) ?? '/workbench';
  }

  private static redirect(location: string, cookies: readonly string[] = []): Response {
    const headers = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    for (const cookie of cookies) headers.append('set-cookie', cookie);
    return new Response(null, { status: 302, headers });
  }

  private async start(url: URL): Promise<Response> {
    const prepared = IdentityReplies.value(await this.config.authority.prepareBrowser({ origin: this.config.origin,
      ...(this.config.projectId === undefined ? {} : { projectId: this.config.projectId }), returnTo: this.returnTo(url.searchParams.get('return')) }));
    return IdentityBrowserHttp.redirect(prepared.authorizationUrl, [cookieHeader(loginCookie(prepared.state), prepared.cookie,
      { maxAge: Math.max(0, prepared.expiresAt - Math.floor(Date.now() / 1000)) })]);
  }

  private async finish(request: Request, query: URLSearchParams): Promise<Response> {
    if ([...query.keys()].some((key) => !['code', 'state'].includes(key) || query.getAll(key).length !== 1)) throw new IdentityError('INVALID_PASS');
    const state = query.get('state');
    const code = query.get('code');
    if (!state || !code || !/^[A-Za-z0-9_-]{43}$/.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new IdentityError('INVALID_PASS');
    // A completed callback may be reloaded after its attempt cookie was cleared.
    const candidates = [cookieValue(request, loginCookie(state)), ...cookieValues(request, BROWSER_SESSION_COOKIE)];
    for (const cookie of new Set(candidates)) {
      if (!cookie || !/^[A-Za-z0-9_-]{43}$/.test(cookie)) continue;
      try {
        const complete = IdentityReplies.value(await this.config.authority.completeBrowser({ origin: this.config.origin, cookie, state, code }));
        return IdentityBrowserHttp.redirect(complete.returnTo, [cookieHeader(BROWSER_SESSION_COOKIE, cookie,
          { maxAge: Math.max(0, complete.sessionExpiresAt - Math.floor(Date.now() / 1000)) }), cookieHeader(loginCookie(state), '', { maxAge: 0 })]);
      } catch (error) {
        if (error instanceof IdentityError && error.code === 'INVALID_PASS') continue;
        throw error;
      }
    }
    throw new IdentityError('INVALID_PASS');
  }

  /** Trusted gate input only. A palette or public response never receives the raw access token. */
  async access(request: Request): Promise<string | null> {
    for (const cookie of cookieValues(request, BROWSER_SESSION_COOKIE)) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(cookie)) continue;
      try {
        return IdentityReplies.value(await this.config.authority.browserAccess(this.config.origin, cookie));
      } catch (error) {
        if (error instanceof IdentityError && error.code === 'INVALID_PASS') continue;
        throw error;
      }
    }
    return null;
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (![BROWSER_IDENTITY_PATH + '/start', BROWSER_IDENTITY_PATH + '/callback', BROWSER_IDENTITY_PATH + '/logout', BROWSER_IDENTITY_PATH + '/signed-out'].includes(url.pathname)) return null;
    if (url.origin !== this.config.origin) return new Response(null, { status: 404 });
    const method = url.pathname.endsWith('/logout') ? 'POST' : 'GET';
    if (request.method !== method) return new Response(null, { status: 405, headers: { allow: method, 'cache-control': 'no-store' } });
    try {
      if (url.pathname.endsWith('/start')) return await this.start(url);
      if (url.pathname.endsWith('/callback')) return await this.finish(request, url.searchParams);
      if (url.pathname.endsWith('/signed-out')) {
        const back = this.safeReturn(url.searchParams.get('return'));
        return signedOutPage(back ? `${BROWSER_IDENTITY_PATH}/start?return=${encodeURIComponent(back)}` : BROWSER_IDENTITY_PATH + '/start');
      }
      if (request.headers.get('origin') !== this.config.origin) throw new IdentityError('FORBIDDEN');
      for (const cookie of cookieValues(request, BROWSER_SESSION_COOKIE)) {
        if (/^[A-Za-z0-9_-]{43}$/.test(cookie)) IdentityReplies.value(await this.config.authority.revokeBrowser(this.config.origin, cookie));
      }
      const back = this.safeReturn(url.searchParams.get('return')) ?? this.safeReturn(request.headers.get('referer'));
      const landing = back ? `${BROWSER_IDENTITY_PATH}/signed-out?return=${encodeURIComponent(back)}` : BROWSER_IDENTITY_PATH + '/signed-out';
      return IdentityBrowserHttp.redirect(landing, [cookieHeader(BROWSER_SESSION_COOKIE, '', { maxAge: 0 })]);
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return signInFailedPage(BROWSER_IDENTITY_PATH + '/start', failure.message, failure.status);
    }
  }
}
