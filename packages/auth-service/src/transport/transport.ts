import { IdentityError, ProjectAccessRevisions } from '@mosetta/identity';
import type {
  ICurrentProjectAccess,
  IIdentityCodeExchange,
  IIdentityDelegatedAccess,
  IIdentityDelegationRequest,
  IIdentityProfile,
  IIdentityTokens,
  IIdentityTransport,
  IPublicAccessKey,
  TIdentityErrorCode,
} from '@mosetta/identity';
import { asFetch, INTERNAL_SECRET_HEADER, normalizeBaseUrl, normalizeInternalSecret } from '@mosetta/host-platform/internal';
import type { TInternalFetch } from '@mosetta/host-platform/internal';

export interface IBrowserLoginInput {
  readonly origin: string;
  readonly projectId?: string;
  readonly returnTo: string;
}

export interface IBrowserLoginPrepared {
  readonly nonce: string;
  readonly state: string;
  readonly expiresAt: number;
}

export interface IBrowserLoginComplete {
  readonly returnTo: string;
  readonly sessionExpiresAt: number;
}

export interface IIdentityBrowserStart {
  readonly cookie: string;
  readonly state: string;
  readonly authorizationUrl: string;
  readonly expiresAt: number;
}

export interface IIdentityBrowserCallback {
  readonly origin: string;
  readonly cookie: string;
  readonly state: string;
  readonly code: string;
}

export type TIdentityReply<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: TIdentityErrorCode };

export interface IIdentityServiceBinding {
  invitationCommand?(token: string, projectId: string, command: unknown): Promise<TIdentityReply<unknown>>;
  publicKeys(): Promise<TIdentityReply<{ readonly keys: readonly IPublicAccessKey[] }>>;
  current(token: string, projectId: string, fresh: boolean): Promise<TIdentityReply<ICurrentProjectAccess>>;
  profile(token: string): Promise<TIdentityReply<IIdentityProfile>>;
  refresh(token: string): Promise<TIdentityReply<IIdentityTokens>>;
  redeemBrowser(input: IIdentityCodeExchange): Promise<TIdentityReply<IIdentityTokens>>;
  prepareBrowser(input: IBrowserLoginInput): Promise<TIdentityReply<IIdentityBrowserStart>>;
  completeBrowser(input: IIdentityBrowserCallback): Promise<TIdentityReply<IBrowserLoginComplete>>;
  browserAccess(origin: string, cookie: string): Promise<TIdentityReply<string>>;
  revokeBrowser(origin: string, cookie: string): Promise<TIdentityReply<boolean>>;
  delegate(token: string, request: IIdentityDelegationRequest): Promise<TIdentityReply<IIdentityDelegatedAccess>>;
}

/** An explicit data envelope preserves safe error codes across transport boundaries. */
export class IdentityReplies {
  static async capture<T>(read: () => Promise<T>): Promise<TIdentityReply<T>> {
    try {
      return { ok: true, value: await read() };
    } catch (error) {
      return { ok: false, code: error instanceof IdentityError ? error.code : 'IDENTITY_UNAVAILABLE' };
    }
  }

  static value<T>(reply: TIdentityReply<T>): T {
    if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean') throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (reply.ok) return reply.value;
    throw IdentityError.fromCode(reply.code);
  }
}

/** Runtime transport only; the binding itself is never included in a palette's environment. */
export class IdentityRpcTransport implements IIdentityTransport {
  constructor(private readonly binding: IIdentityServiceBinding) {}

  async current(token: string, projectId: string, options: { readonly fresh: boolean }): Promise<ICurrentProjectAccess> {
    try {
      const current = IdentityReplies.value(await this.binding.current(token, projectId, options.fresh));
      ProjectAccessRevisions.require(current?.accessRevision);
      return current;
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async profile(token: string): Promise<IIdentityProfile> {
    try {
      return IdentityReplies.value(await this.binding.profile(token));
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}

export const AUTH_INTERNAL_PREFIX = '/internal';

export interface IAuthHttpClientConfig {
  readonly baseUrl: string;
  readonly secret: string;
  readonly fetch?: TInternalFetch;
}

/** Portable HTTP client implementing IIdentityServiceBinding over any fetch transport (CF Service Binding or HTTPS). */
export class AuthHttpClient implements IIdentityServiceBinding {
  private readonly baseUrl: string;

  private readonly secret: string;

  private readonly send: (request: Request) => Promise<Response>;

  constructor(config: IAuthHttpClientConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.secret = normalizeInternalSecret(config.secret);
    this.send = asFetch(config.fetch ?? ((request) => fetch(request)));
  }

  private async requestJson<T>(request: Request): Promise<TIdentityReply<T>> {
    let response: Response;
    try {
      response = await this.send(request);
    } catch {
      return { ok: false, code: 'IDENTITY_UNAVAILABLE' };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { ok: false, code: 'IDENTITY_UNAVAILABLE' };
    }
    if (!response.ok) {
      const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
      return { ok: false, code: typeof code === 'string' ? code as TIdentityErrorCode : 'IDENTITY_UNAVAILABLE' };
    }
    return { ok: true, value: body as T };
  }

  private post<T>(path: string, payload: Record<string, unknown>): Promise<TIdentityReply<T>> {
    return this.requestJson<T>(new Request(this.baseUrl + AUTH_INTERNAL_PREFIX + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        [INTERNAL_SECRET_HEADER]: this.secret,
      },
      body: JSON.stringify(payload),
    }));
  }

  publicKeys(): Promise<TIdentityReply<{ readonly keys: readonly IPublicAccessKey[] }>> {
    return this.requestJson<{ readonly keys: readonly IPublicAccessKey[] }>(
      new Request(this.baseUrl + '/.well-known/jwks.json', { method: 'GET' }),
    );
  }

  current(token: string, projectId: string, fresh: boolean): Promise<TIdentityReply<ICurrentProjectAccess>> {
    return this.post<ICurrentProjectAccess>('/current', { token, projectId, fresh });
  }

  profile(token: string): Promise<TIdentityReply<IIdentityProfile>> {
    return this.post<IIdentityProfile>('/profile', { token });
  }

  refresh(token: string): Promise<TIdentityReply<IIdentityTokens>> {
    return this.post<IIdentityTokens>('/refresh', { token });
  }

  redeemBrowser(input: IIdentityCodeExchange): Promise<TIdentityReply<IIdentityTokens>> {
    return this.post<IIdentityTokens>('/redeem-browser', { input });
  }

  prepareBrowser(input: IBrowserLoginInput): Promise<TIdentityReply<IIdentityBrowserStart>> {
    return this.post<IIdentityBrowserStart>('/browser/prepare', { input });
  }

  completeBrowser(input: IIdentityBrowserCallback): Promise<TIdentityReply<IBrowserLoginComplete>> {
    return this.post<IBrowserLoginComplete>('/browser/complete', { input });
  }

  async browserAccess(origin: string, cookie: string): Promise<TIdentityReply<string>> {
    const reply = await this.post<{ accessToken?: string }>('/browser/access', { origin, cookie });
    if (!reply.ok) return reply;
    return typeof reply.value?.accessToken === 'string' ? { ok: true, value: reply.value.accessToken } : { ok: false, code: 'IDENTITY_UNAVAILABLE' };
  }

  async revokeBrowser(origin: string, cookie: string): Promise<TIdentityReply<boolean>> {
    const reply = await this.post<{ revoked?: boolean }>('/browser/revoke', { origin, cookie });
    if (!reply.ok) return reply;
    return typeof reply.value?.revoked === 'boolean' ? { ok: true, value: reply.value.revoked } : { ok: false, code: 'IDENTITY_UNAVAILABLE' };
  }

  delegate(token: string, request: IIdentityDelegationRequest): Promise<TIdentityReply<IIdentityDelegatedAccess>> {
    return this.post<IIdentityDelegatedAccess>('/delegate', { token, request });
  }

  invitationCommand(token: string, projectId: string, command: unknown): Promise<TIdentityReply<unknown>> {
    return this.post<unknown>('/invitations', { token, projectId, command });
  }
}
