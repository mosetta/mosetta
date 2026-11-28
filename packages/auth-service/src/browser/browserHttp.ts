import { Errors } from '@mosetta/core';
import { IdentityError, IdentityRedirects } from '@mosetta/identity';
import { BROWSER_SESSION_COOKIE, IDENTITY_COOKIE_PREFIX } from '@mosetta/server-action/core';
import { AuthCookies } from '../cookies/cookies';
import { AuthErrorBoundary } from '../errors';
import { AuthHttpProtocol } from '../http/httpProtocol';
import { IdentityReplies } from '../transport/transport';
import type { IIdentityServiceBinding } from '../transport/transport';
import { signedOutPage, signInFailedPage } from '../ui/identityPage';

export const BROWSER_IDENTITY_PATH = '/__mosetta__/identity';
const CALLBACK_QUERY_KEYS = new Set(['code', 'state']);
const BROWSER_ROUTES = new Set([
  BROWSER_IDENTITY_PATH + '/start',
  BROWSER_IDENTITY_PATH + '/callback',
  BROWSER_IDENTITY_PATH + '/logout',
  BROWSER_IDENTITY_PATH + '/signed-out',
]);
const loginCookie = (state: string): string => IDENTITY_COOKIE_PREFIX + 'login-' + state;

export interface IIdentityBrowserHost {
  readonly origin: string;
  readonly projectId?: string;
  readonly authority: IIdentityServiceBinding;
}

/** First-party browser entry: the host receives only an opaque cookie and safe return metadata. */
export class IdentityBrowserHttp {
  constructor(private readonly config: IIdentityBrowserHost) {
    if (!IdentityRedirects.valid(config.origin) || new URL(config.origin).origin !== config.origin) {
      throw new IdentityError('INVALID_CONFIG');
    }
  }

  private safeReturn(value: string | null): string | null {
    if (!value || value.length > 4096) return null;
    try {
      const back = new URL(value, this.config.origin);
      return back.origin === this.config.origin && !back.pathname.startsWith(BROWSER_IDENTITY_PATH + '/')
        ? back.pathname + back.search + back.hash
        : null;
    } catch {
      // safe: malformed return URL falls back to the default workbench landing path
      return null;
    }
  }

  private returnTo(value: string | null): string {
    return this.safeReturn(value) ?? '/workbench';
  }

  private async start(url: URL): Promise<Response> {
    const prepared = IdentityReplies.value(await this.config.authority.prepareBrowser({
      origin: this.config.origin,
      ...(this.config.projectId === undefined ? {} : { projectId: this.config.projectId }),
      returnTo: this.returnTo(url.searchParams.get('return')),
    }));
    const maxAge = Math.max(0, prepared.expiresAt - Math.floor(Date.now() / 1000));
    return AuthHttpProtocol.redirect(prepared.authorizationUrl, {
      cookies: [AuthCookies.header(loginCookie(prepared.state), prepared.cookie, { maxAge })],
    });
  }

  private async finish(request: Request, query: URLSearchParams): Promise<Response> {
    if (!AuthHttpProtocol.hasUniqueKeys(query, CALLBACK_QUERY_KEYS)) throw new IdentityError('INVALID_PASS');
    const state = query.get('state');
    const code = query.get('code');
    if (!AuthHttpProtocol.isOpaqueToken(state) || !AuthHttpProtocol.isOpaqueToken(code)) {
      throw new IdentityError('INVALID_PASS');
    }
    // A completed callback may be reloaded after its attempt cookie was cleared.
    const candidates = [AuthCookies.value(request, loginCookie(state)), ...AuthCookies.values(request, BROWSER_SESSION_COOKIE)];
    for (const cookie of new Set(candidates)) {
      if (!AuthHttpProtocol.isOpaqueToken(cookie)) continue;
      try {
        const complete = IdentityReplies.value(await this.config.authority.completeBrowser({
          origin: this.config.origin,
          cookie,
          state,
          code,
        }));
        const maxAge = Math.max(0, complete.sessionExpiresAt - Math.floor(Date.now() / 1000));
        return AuthHttpProtocol.redirect(complete.returnTo, {
          cookies: [
            AuthCookies.header(BROWSER_SESSION_COOKIE, cookie, { maxAge }),
            AuthCookies.header(loginCookie(state), '', { maxAge: 0 }),
          ],
        });
      } catch (error) {
        if (AuthErrorBoundary.isCode(error, 'INVALID_PASS')) continue;
        throw error;
      }
    }
    throw new IdentityError('INVALID_PASS');
  }

  private renderSignedOut(url: URL): Response {
    const back = this.safeReturn(url.searchParams.get('return'));
    const target = back
      ? `${BROWSER_IDENTITY_PATH}/start?return=${encodeURIComponent(back)}`
      : BROWSER_IDENTITY_PATH + '/start';
    return signedOutPage(target);
  }

  private async logout(request: Request, url: URL): Promise<Response> {
    if (request.headers.get('origin') !== this.config.origin) throw new IdentityError('FORBIDDEN');
    for (const cookie of AuthCookies.values(request, BROWSER_SESSION_COOKIE)) {
      if (AuthHttpProtocol.isOpaqueToken(cookie)) {
        IdentityReplies.value(await this.config.authority.revokeBrowser(this.config.origin, cookie));
      }
    }
    const back = this.safeReturn(url.searchParams.get('return')) ?? this.safeReturn(request.headers.get('referer'));
    const landing = back
      ? `${BROWSER_IDENTITY_PATH}/signed-out?return=${encodeURIComponent(back)}`
      : BROWSER_IDENTITY_PATH + '/signed-out';
    return AuthHttpProtocol.redirect(landing, {
      cookies: [AuthCookies.header(BROWSER_SESSION_COOKIE, '', { maxAge: 0 })],
    });
  }

  /** Trusted gate input only. A palette or public response never receives the raw access token. */
  async access(request: Request): Promise<string | null> {
    for (const cookie of AuthCookies.values(request, BROWSER_SESSION_COOKIE)) {
      if (!AuthHttpProtocol.isOpaqueToken(cookie)) continue;
      try {
        return IdentityReplies.value(await this.config.authority.browserAccess(this.config.origin, cookie));
      } catch (error) {
        if (AuthErrorBoundary.isCode(error, 'INVALID_PASS')) continue;
        throw error;
      }
    }
    return null;
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!BROWSER_ROUTES.has(url.pathname)) return null;
    if (url.origin !== this.config.origin) return new Response(null, { status: 404 });
    const method = url.pathname.endsWith('/logout') ? 'POST' : 'GET';
    if (request.method !== method) return AuthHttpProtocol.methodNotAllowed(method);
    try {
      if (url.pathname.endsWith('/start')) return await this.start(url);
      if (url.pathname.endsWith('/callback')) return await this.finish(request, url.searchParams);
      if (url.pathname.endsWith('/signed-out')) return this.renderSignedOut(url);
      return await this.logout(request, url);
    } catch (error) {
      const failure = AuthErrorBoundary.toFailure(Errors.toError(error));
      return signInFailedPage(BROWSER_IDENTITY_PATH + '/start', failure.message, failure.status);
    }
  }
}
