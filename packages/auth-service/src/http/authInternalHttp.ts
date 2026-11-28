import { Errors } from '@mosetta/core';
import { IdentityBodies, IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityCodeExchange, IIdentityDelegationRequest } from '@mosetta/identity';
import { InternalSecretGuard } from '@mosetta/host-platform';
import type { SqlProjectInvitations } from '@mosetta/tenancy';
import { BrowserSessionLocator } from '../browser/browserSessionStore';
import type { IBrowserSessionBinding, IBrowserSessionStore } from '../browser/browserSessionStore';
import { AuthErrorBoundary } from '../errors';
import { AUTH_INTERNAL_PREFIX, IdentityReplies } from '../transport/transport';
import type { IBrowserLoginInput, IIdentityBrowserCallback } from '../transport/transport';
import { AuthHttpProtocol } from './httpProtocol';
import { InvitationCommands } from './invitationCommands';
import type { IIdentityRuntime } from './runtime';

export interface IAuthInternalDependencies {
  readonly origin: string;
  readonly runtime: () => IIdentityRuntime;
  readonly sessions: () => IBrowserSessionStore;
  readonly invitations: (token: string) => SqlProjectInvitations;
  readonly revokeUpstream?: (personId: string) => Promise<void>;
}

const ROUTES = new Set([
  '/current',
  '/profile',
  '/refresh',
  '/redeem-browser',
  '/delegate',
  '/browser/prepare',
  '/browser/complete',
  '/browser/access',
  '/browser/revoke',
  '/invitations',
]);

function requireToken(input: Record<string, unknown>): string {
  if (typeof input.token !== 'string') throw new IdentityError('INVALID_PASS');
  return input.token;
}

function requireOriginAndCookie(input: Record<string, unknown>): { readonly origin: string; readonly cookie: string } {
  if (typeof input.origin !== 'string' || typeof input.cookie !== 'string') {
    throw new IdentityError('INVALID_REQUEST');
  }
  return { origin: input.origin, cookie: input.cookie };
}

/** Portable /internal/* HTTP handler for auth-service, protected by mandatory shared internal secret. */
export class AuthInternalHttp {
  private readonly guard: InternalSecretGuard;

  constructor(
    private readonly deps: IAuthInternalDependencies,
    internalSecret: string | undefined,
  ) {
    this.guard = new InternalSecretGuard(internalSecret);
  }

  private async personIdOf(held: IBrowserSessionBinding): Promise<string | null> {
    try {
      const accessReply = await held.access();
      if (!accessReply.ok) return null;
      const proof = await this.deps.runtime().verifier.verify(accessReply.value);
      return proof.personId;
    } catch {
      // safe: best-effort upstream revocation skips lookup when session is already invalid or unreadable
      return null;
    }
  }

  private async handleTokenRoute(sub: string, input: Record<string, unknown>): Promise<Response | null> {
    if (sub === '/current') {
      const token = requireToken(input);
      if (typeof input.projectId !== 'string' || typeof input.fresh !== 'boolean') {
        throw new IdentityError('INVALID_REQUEST');
      }
      return AuthHttpProtocol.json(200, await this.deps.runtime().service.current(token, input.projectId, { fresh: input.fresh }));
    }
    if (sub === '/profile') {
      return AuthHttpProtocol.json(200, await this.deps.runtime().service.profile(requireToken(input)));
    }
    if (sub === '/refresh') {
      return AuthHttpProtocol.json(200, await this.deps.runtime().service.refresh(requireToken(input)));
    }
    if (sub === '/redeem-browser') {
      return AuthHttpProtocol.json(200, await this.deps.runtime().exchange.browser(input.input as IIdentityCodeExchange));
    }
    if (sub === '/delegate') {
      return AuthHttpProtocol.json(
        200,
        await this.deps.runtime().delegation.issue(requireToken(input), input.request as IIdentityDelegationRequest),
      );
    }
    return null;
  }

  private async handleBrowserRoute(sub: string, input: Record<string, unknown>): Promise<Response | null> {
    if (sub === '/browser/prepare') {
      const login = input.input as IBrowserLoginInput;
      const cookie = IdentitySecrets.random();
      const held = await BrowserSessionLocator.open(this.deps.sessions(), login?.origin, cookie);
      const prepared = IdentityReplies.value(await held.prepare(login));
      return AuthHttpProtocol.json(200, {
        cookie,
        state: prepared.state,
        expiresAt: prepared.expiresAt,
        authorizationUrl: this.deps.origin + '/authorize?request=' + prepared.nonce,
      });
    }
    if (sub === '/browser/complete') {
      const callback = input.input as IIdentityBrowserCallback;
      const held = await BrowserSessionLocator.open(this.deps.sessions(), callback?.origin, callback?.cookie);
      return AuthHttpProtocol.json(200, IdentityReplies.value(await held.complete(callback.state, callback.code)));
    }
    if (sub === '/browser/access') {
      const { origin, cookie } = requireOriginAndCookie(input);
      const held = await BrowserSessionLocator.open(this.deps.sessions(), origin, cookie);
      return AuthHttpProtocol.json(200, { accessToken: IdentityReplies.value(await held.access()) });
    }
    if (sub === '/browser/revoke') {
      const { origin, cookie } = requireOriginAndCookie(input);
      const held = await BrowserSessionLocator.open(this.deps.sessions(), origin, cookie);
      const personId = this.deps.revokeUpstream ? await this.personIdOf(held) : null;
      const revoked = IdentityReplies.value(await held.revoke());
      if (personId && this.deps.revokeUpstream) {
        await this.deps.revokeUpstream(personId).catch(() => undefined);
      }
      return AuthHttpProtocol.json(200, { revoked });
    }
    return null;
  }

  private async handleInvitationRoute(input: Record<string, unknown>): Promise<Response> {
    const token = requireToken(input);
    if (typeof input.projectId !== 'string') throw new IdentityError('INVALID_REQUEST');
    const runtime = this.deps.runtime();
    const result = await InvitationCommands.execute({
      invitations: this.deps.invitations(token),
      projectId: input.projectId,
      input: input.command,
      origin: runtime.devices.originOf(),
    });
    return AuthHttpProtocol.json(200, result);
  }

  async handle(request: Request): Promise<Response | null> {
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith(AUTH_INTERNAL_PREFIX + '/')) return null;
    const sub = pathname.slice(AUTH_INTERNAL_PREFIX.length);
    if (!ROUTES.has(sub)) return null;
    const denied = this.guard.check(request);
    if (denied) return denied;
    if (request.method !== 'POST') {
      return AuthHttpProtocol.json(405, { error: { code: 'INVALID_REQUEST', message: 'POST required' } });
    }
    try {
      const body = await IdentityBodies.json(request, 65_536);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new IdentityError('INVALID_REQUEST');
      const input = body as Record<string, unknown>;
      return await this.handleTokenRoute(sub, input)
        ?? await this.handleBrowserRoute(sub, input)
        ?? await this.handleInvitationRoute(input);
    } catch (error) {
      return AuthErrorBoundary.toJsonResponse(Errors.toError(error));
    }
  }
}
