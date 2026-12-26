import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type {
  IIdentityDelegatedAccess,
  IIdentityDelegationRequest,
  IIdentityPersonAccess,
  IIdentityPrivatePort,
  IIdentityRequestCaller,
  IdentityRequestAccess,
  TIdentityInvocationFactory,
} from '@mosetta/identity';
import { IdentityReplies } from '@mosetta/host-platform/internal';
import { BROWSER_SESSION_COOKIE } from '@mosetta/server-action/core';
import { splitPath } from '@mosetta/server/routes';
import { cookieValues } from '@mosetta/host-platform/tokens';
import { hostSessionOf, RECOVERY_PATH, withProjectIdentity } from '@mosetta/host-platform/host';
import type { IHostConfig, IHostIdentity, IHostSession } from '@mosetta/host-platform/host';
import { IdentityBrowserHttp, BROWSER_IDENTITY_PATH } from '../browser/browserHttp';
import { AuthErrorBoundary } from '../errors';
import { AuthHttpProtocol } from '../http/httpProtocol';
import { identityConsumerOf, resolveAuthorityBinding } from './consumer';
import type { IIdentityConsumerEnv } from './consumer';

export type { IHostSession };

export interface IIdentityHostOptions {
  /** Trusted page routes, with the same decoded-segment reading as the host's page router. */
  readonly editPages?: readonly string[];
}

type TCredentialSource = 'explicit' | 'browser' | 'anonymous';
const browserPaths = new Set(['start', 'callback', 'logout', 'signed-out'].map((tail) => BROWSER_IDENTITY_PATH + '/' + tail));
const pagePath = (pathname: string): string => '/' + splitPath(pathname).join('/');

/** Lives for one inbound event. Only credential selection is frozen; current decisions keep their original TTL. */
export class IdentityHostAccess implements IHostIdentity {
  private readonly request: Request;

  private readonly projectId: string;

  private readonly env: IIdentityConsumerEnv;

  private source: TCredentialSource | null = null;

  private consumer: IdentityRequestAccess | null = null;

  private browser: IdentityBrowserHttp | null = null;

  private cachedBrowserAccess: Promise<string | null> | null = null;

  private cachedCaller: { readonly value: IIdentityRequestCaller | null } | null = null;

  private readonly editPages: readonly string[];

  private readonly credentialRequest: Request;

  constructor(
    ...args: [request: Request, projectId: string, env: IIdentityConsumerEnv, options?: IIdentityHostOptions]
  ) {
    const [request, projectId, env, options = {}] = args;
    this.request = request;
    this.projectId = projectId;
    this.env = env;
    this.editPages = (options.editPages ?? []).map(pagePath);
    // Keep credential headers independent of later admission/header rewriting. No body is needed
    // for selection, and the original Request remains available for the browser protocol.
    this.credentialRequest = new Request(request.url, { method: request.method, headers: request.headers });
  }

  private browserOf(): IdentityBrowserHttp {
    if (!this.browser) {
      const authority = resolveAuthorityBinding(this.env.IDENTITY_AUTHORITY, this.env.IDENTITY_ISSUER, this.env.IDENTITY_INTERNAL_SECRET);
      this.browser = new IdentityBrowserHttp({ origin: new URL(this.request.url).origin, projectId: this.projectId, authority });
    }
    return this.browser;
  }

  private browserAccessFor(request: Request): Promise<string | null> {
    if (request === this.credentialRequest) {
      this.cachedBrowserAccess ??= this.browserOf().access(request).catch((error: unknown) => {
        this.cachedBrowserAccess = null;
        throw error;
      });
      return this.cachedBrowserAccess;
    }
    return this.browserOf().access(request);
  }

  private consumerOf(): IdentityRequestAccess {
    this.consumer ??= identityConsumerOf(this.env, { access: (request) => this.browserAccessFor(request) });
    return this.consumer;
  }

  private firstParty(): boolean {
    const request = this.credentialRequest;
    const origin = request.headers.get('origin');
    if (origin !== null) return origin === new URL(request.url).origin;
    return request.headers.get('sec-fetch-site') === 'same-origin';
  }

  private cookieAllowed(): boolean {
    const request = this.credentialRequest;
    const url = new URL(request.url);
    const origin = request.headers.get('origin');
    if (this.firstParty()) return true;
    if (origin !== null && origin !== url.origin) return false;
    // A return to a known editor page may be a cross-site top-level navigation. Arbitrary GET
    // handlers do not get this exception: they may make changing callbacks during execution.
    if (
      !['GET', 'HEAD'].includes(request.method)
      || request.headers.get('sec-fetch-mode') !== 'navigate'
      || request.headers.get('sec-fetch-dest') !== 'document'
    ) {
      return false;
    }
    // A disconnected editor cannot link to the host's read-only recovery form.
    // Allow address-bar navigation only. Callbacks and writes still require firstParty().
    if (url.pathname.startsWith('/__mosetta__/')) {
      return url.pathname === RECOVERY_PATH && request.method === 'GET' && request.headers.get('sec-fetch-site') === 'none';
    }
    if (url.pathname.startsWith('/api/')) return false;
    if (!this.editPages.length) return true;
    const path = pagePath(url.pathname);
    return this.editPages.some((page) => path === page || path.startsWith((page === '/' ? '' : page) + '/'));
  }

  private selectedSource(): TCredentialSource {
    if (this.source === null) {
      this.source = this.credentialRequest.headers.has('authorization')
        ? 'explicit'
        : this.cookieAllowed() && cookieValues(this.credentialRequest, BROWSER_SESSION_COOKIE).length
          ? 'browser'
          : 'anonymous';
    }
    return this.source;
  }

  private async browserRecover<T>(read: () => Promise<T | null>): Promise<T | null> {
    try {
      return await read();
    } catch (error) {
      // A browser cookie whose family was revoked on another host still holds a short-lived local
      // access token until access_expires. Treat INVALID_PASS on a browser cookie as signed-out so
      // gateKeeper redirects to sign-in instead of returning 401 JSON. Explicit Bearer tokens stay strict.
      if (this.selectedSource() === 'browser' && AuthErrorBoundary.isCode(error, 'INVALID_PASS')) {
        return null;
      }
      throw error;
    }
  }

  /** Check exact BFF paths before constructing a browser adapter or touching the Root binding. */
  handleBrowser(): Promise<Response | null> {
    if (!browserPaths.has(new URL(this.request.url).pathname)) return Promise.resolve(null);
    return this.browserOf().handle(this.request);
  }

  caller(): Promise<IIdentityRequestCaller | null> {
    if (this.selectedSource() === 'anonymous') return Promise.resolve(null);
    if (this.cachedCaller !== null) {
      const kept = this.cachedCaller.value;
      if (kept === null) return Promise.resolve(null);
      const now = Date.now();
      if (kept.proof.expiresAt * 1000 > now && kept.current.cacheable && kept.current.expiresAtMs > now) {
        return Promise.resolve(kept);
      }
      this.cachedCaller = null;
    }
    return this.browserRecover(async () => {
      const consumer = this.consumerOf();
      let resolved: IIdentityRequestCaller | null;
      try {
        resolved = await consumer.caller(this.credentialRequest, this.projectId);
      } catch (error) {
        if (!AuthErrorBoundary.isCode(error, 'IDENTITY_UNAVAILABLE')) throw error;
        // A nearly-expired cached current-access decision can cross its deadline while a profile
        // miss is in flight (IdentityCallerProfiles rejects current.expiresAtMs <= checked), or a
        // single internal hop can briefly fail. Retry once with fresh authority reads before 503.
        resolved = await consumer.caller(this.credentialRequest, this.projectId, { fresh: true });
      }
      if (resolved === null) {
        this.cachedCaller = { value: null };
      } else {
        const now = Date.now();
        if (resolved.current.cacheable && resolved.current.expiresAtMs > now && resolved.proof.expiresAt * 1000 > now) {
          this.cachedCaller = { value: resolved };
        }
      }
      return resolved;
    });
  }

  /** Callback authority excludes the known editor navigation exception. */
  callbackCaller(): Promise<IIdentityRequestCaller | null> {
    if (this.selectedSource() === 'browser' && !this.firstParty()) return Promise.resolve(null);
    return this.caller();
  }

  browserSession(): Promise<IIdentityPersonAccess | null> {
    if (this.selectedSource() !== 'browser') return Promise.resolve(null);
    return this.browserRecover(() => this.consumerOf().interactive(this.credentialRequest));
  }

  interactive(): Promise<IIdentityPersonAccess | null> {
    if (this.selectedSource() === 'anonymous') return Promise.resolve(null);
    return this.browserRecover(() => this.consumerOf().interactive(this.credentialRequest));
  }

  /** Source-qualified native ports exclude the editor cross-site navigation exception unless explicitly opted in for trusted defaults bootstrap. */
  bindInvocation<T extends IIdentityPrivatePort>(
    create: TIdentityInvocationFactory<T>,
    options?: { readonly allowEditNavigation?: boolean },
  ): Promise<T | null> {
    const source = this.selectedSource();
    if (source === 'anonymous') return Promise.resolve(null);
    if (source === 'browser' && !this.firstParty() && !options?.allowEditNavigation) return Promise.resolve(null);
    return this.browserRecover(() => this.consumerOf().bindInvocation(this.credentialRequest, create));
  }

  /** Trusted module callbacks only; editor navigation does not grant callback authority. */
  delegate(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess> {
    const source = this.selectedSource();
    if (source === 'anonymous') return Promise.reject(new IdentityError('INVALID_PASS'));
    if (source === 'browser' && !this.firstParty()) return Promise.reject(new IdentityError('FORBIDDEN'));
    return this.consumerOf().delegate(this.credentialRequest, selection);
  }

  /** Trusted destination-bound Worker proxy only. The destination is fixed by host configuration. */
  forward(target: Request, send: (request: Request) => Promise<Response>): Promise<Response> {
    if (this.selectedSource() === 'anonymous') {
      const headers = new Headers(target.headers);
      headers.delete('authorization');
      headers.delete('cookie');
      return send(new Request(target, { headers, redirect: 'manual' }));
    }
    // A known editor's top-level return may cross origins. It may reach the configured trusted
    // Worker, while delegate() and inward() still refuse cookie authority for arbitrary callbacks.
    return this.consumerOf().forward(this.credentialRequest, target, send);
  }

  /** Root command bridge bound to this host project and this event's frozen original credential. */
  async invitationCommand(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!['GET', 'POST'].includes(request.method)) return new Response(null, { status: 405 });
    if (request.method === 'POST' && request.headers.get('origin') !== url.origin) throw new IdentityError('FORBIDDEN');
    const command = request.method === 'GET' ? { do: 'list' } : await IdentityBodies.json(request);
    const binding = this.env.IDENTITY_AUTHORITY
      ? resolveAuthorityBinding(this.env.IDENTITY_AUTHORITY, this.env.IDENTITY_ISSUER, this.env.IDENTITY_INTERNAL_SECRET)
      : null;
    if (!binding?.invitationCommand || !this.env.IDENTITY_ISSUER) throw new IdentityError('IDENTITY_UNAVAILABLE');
    // The target is configuration, not a URL or project from a request body.
    const target = new Request(new URL('/v1/invitations', this.env.IDENTITY_ISSUER), { method: 'POST' });
    return this.forward(target, async (outbound) => {
      const token = AuthHttpProtocol.extractBearerToken(outbound);
      if (!token) throw new IdentityError('INVALID_PASS');
      const value = IdentityReplies.value(await binding.invitationCommand!(token, this.projectId, command));
      return AuthHttpProtocol.json(200, value, { 'referrer-policy': 'no-referrer' });
    });
  }

  static session = hostSessionOf;

  /** Use the selected credential's current may even when the person owns the project. */
  async bounded<C extends IHostConfig>(config: C): Promise<C> {
    if (config.projectId !== this.projectId) throw new IdentityError('INVALID_CONFIG');
    const caller = await this.caller();
    return {
      ...config,
      people: new Map(caller ? [[caller.person.id, caller.current.may]] : []),
      scopeIds: caller?.current.scopeIds ?? [],
      identity: this,
    };
  }

  /** Called only after routing selects a protected action or custom handler for execution. */
  async inward(request: Request): Promise<Request> {
    // The editor navigation exception never grants callback authority to a custom handler
    // matched at an editor URL. Explicit Bearer selection remains independent of cookies.
    const caller = await this.callbackCaller();
    return withProjectIdentity(request, hostSessionOf(caller), {
      projectId: this.projectId, scopeIds: caller?.current.scopeIds ?? [],
    }, caller?.current.may);
  }

  static failure(error: unknown): Response {
    return AuthErrorBoundary.toJsonResponse(error);
  }
}
