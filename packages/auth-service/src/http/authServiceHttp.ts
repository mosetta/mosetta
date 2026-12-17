import { Errors } from '@mosetta/core';
import { ServerTiming, withServerTiming } from '@mosetta/server/serverTiming';
import type { SqlProjectInvitations } from '@mosetta/tenancy';
import type { IBrowserSessionStore } from '../browser/browserSessionStore';
import { AuthErrorBoundary } from '../errors';
import { IDENTITY_FAVICON_SVG } from '../ui/identityPage';
import { IdentityAccountHttp } from './accountHttp';
import { AuthInternalHttp } from './authInternalHttp';
import { IdentityAuthorizeHttp } from './authorizeHttp';
import { IdentityDeviceHttp } from './deviceHttp';
import { IdentityInvitationHttp } from './invitationHttp';
import type { IIdentityRuntime } from './runtime';
import { IdentitySignIn } from './signIn';
import type { TIdentitySignInConfig } from './signIn';

export interface IAuthServiceHttpDependencies {
  readonly origin: string;
  readonly internalSecret: string | undefined;
  readonly runtime: () => IIdentityRuntime;
  readonly sessions: () => IBrowserSessionStore;
  readonly invitations: (token: string) => SqlProjectInvitations;
  readonly signInConfig: (runtime: IIdentityRuntime) => TIdentitySignInConfig;
  readonly clientIp?: (request: Request) => string | undefined;
}

/** Unified portable HTTP server for the Mosetta identity authority (public OAuth/UI + secret-guarded /internal/*). */
export class AuthServiceHttp {
  private readonly internal: AuthInternalHttp;

  constructor(private readonly deps: IAuthServiceHttpDependencies) {
    this.internal = new AuthInternalHttp({
      origin: deps.origin,
      runtime: deps.runtime,
      sessions: deps.sessions,
      invitations: deps.invitations,
      revokeUpstream: async (personId) => {
        let revoker: ((id: string) => Promise<void>) | undefined;
        try {
          revoker = deps.signInConfig(deps.runtime()).revokeUpstream;
        } catch {
          // safe: upstream session revocation is optional when OIDC sign-in is not configured
          return;
        }
        if (revoker) await revoker(personId);
      },
    }, deps.internalSecret);
  }

  private static tryFavicon(request: Request, pathname: string): Response | null {
    if ((pathname === '/favicon.svg' || pathname === '/favicon.ico') && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : IDENTITY_FAVICON_SVG, {
        status: 200,
        headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' },
      });
    }
    return null;
  }

  private async dispatchSignedInUi(request: Request, runtime: IIdentityRuntime): Promise<Response> {
    const config = this.deps.signInConfig(runtime);
    const signIn = new IdentitySignIn(config, this.deps.clientIp);
    const invitation = await new IdentityInvitationHttp(config.origin, (token) => this.deps.invitations(token), signIn).handle(request);
    if (invitation) return invitation;
    const account = await new IdentityAccountHttp(config.origin, config.home, signIn, runtime.account, runtime.accountRecords, runtime.authorization).handle(request);
    if (account) return account;
    const authorize = await new IdentityAuthorizeHttp(config.origin, signIn, runtime.authorization).handle(request);
    return authorize ?? await signIn.handle(request) ?? new Response(null, { status: 404 });
  }

  private async dispatchPublic(request: Request, pathname: string): Promise<Response> {
    const runtime = this.deps.runtime();
    const status = await runtime.http.handle(request);
    if (status) return status;
    const oauth = await runtime.oauth.handle(request);
    if (oauth) return oauth;
    const device = await new IdentityDeviceHttp(runtime.devices.originOf(), runtime.devices, this.deps.clientIp).handle(request);
    if (device) return device;
    if (pathname === '/v1/invitations') {
      const apiReply = await new IdentityInvitationHttp(runtime.devices.originOf(), (token) => this.deps.invitations(token)).handle(request);
      return apiReply ?? new Response(null, { status: 404 });
    }
    return this.dispatchSignedInUi(request, runtime);
  }

  async handle(request: Request): Promise<Response> {
    const started = Date.now();
    const timing = new ServerTiming();
    let response: Response;
    try {
      const pathname = new URL(request.url).pathname;
      const favicon = AuthServiceHttp.tryFavicon(request, pathname);
      if (favicon) return favicon;
      const internalResponse = await this.internal.handle(request);
      response = internalResponse ?? await this.dispatchPublic(request, pathname);
    } catch (error) {
      response = AuthErrorBoundary.toJsonResponse(Errors.toError(error));
    }
    timing.add('auth', Date.now() - started);
    return withServerTiming(response, timing);
  }
}
