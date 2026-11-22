import { IdentityBodies, IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityCodeExchange, IIdentityDelegationRequest } from '@mosetta/identity';
import { InternalSecretGuard } from '@mosetta/host-platform';
import type { SqlProjectInvitations } from '@mosetta/tenancy';
import { browserSession } from '../browser/browserSessionStore';
import type { IBrowserSessionBinding, IBrowserSessionNamespace } from '../browser/browserSessionStore';
import { AUTH_INTERNAL_PREFIX, IdentityReplies } from '../transport/transport';
import type { IBrowserLoginInput, IIdentityBrowserCallback } from '../transport/transport';
import { invitationCommand } from './invitationCommands';
import type { IIdentityRuntime } from './runtime';

const json = (status: number, body: unknown): Response => Response.json(body, {
  status, headers: { 'cache-control': 'no-store' },
});

function errorResponse(error: unknown): Response {
  const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  return json(failure.status, { error: { code: failure.code, message: failure.message } });
}

export interface IAuthInternalDependencies {
  readonly origin: string;
  readonly runtime: () => IIdentityRuntime;
  readonly sessions: () => IBrowserSessionNamespace;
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
      return null;
    }
  }

  async handle(request: Request): Promise<Response | null> {
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith(AUTH_INTERNAL_PREFIX + '/')) return null;
    const sub = pathname.slice(AUTH_INTERNAL_PREFIX.length);
    if (!ROUTES.has(sub)) return null;
    const denied = this.guard.check(request);
    if (denied) return denied;
    if (request.method !== 'POST') return json(405, { error: { code: 'INVALID_REQUEST', message: 'POST required' } });
    try {
      const body = await IdentityBodies.json(request, 65_536);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new IdentityError('INVALID_REQUEST');
      const input = body as Record<string, unknown>;
      if (sub === '/current') {
        if (typeof input.token !== 'string') throw new IdentityError('INVALID_PASS');
        if (typeof input.projectId !== 'string' || typeof input.fresh !== 'boolean') {
          throw new IdentityError('INVALID_REQUEST');
        }
        return json(200, await this.deps.runtime().service.current(input.token, input.projectId, { fresh: input.fresh }));
      }
      if (sub === '/profile') {
        if (typeof input.token !== 'string') throw new IdentityError('INVALID_PASS');
        return json(200, await this.deps.runtime().service.profile(input.token));
      }
      if (sub === '/refresh') {
        if (typeof input.token !== 'string') throw new IdentityError('INVALID_PASS');
        return json(200, await this.deps.runtime().service.refresh(input.token));
      }
      if (sub === '/redeem-browser') {
        return json(200, await this.deps.runtime().exchange.browser(input.input as IIdentityCodeExchange));
      }
      if (sub === '/delegate') {
        if (typeof input.token !== 'string') throw new IdentityError('INVALID_PASS');
        return json(200, await this.deps.runtime().delegation.issue(input.token, input.request as IIdentityDelegationRequest));
      }
      if (sub === '/browser/prepare') {
        const login = input.input as IBrowserLoginInput;
        const cookie = IdentitySecrets.random();
        const held = await browserSession(this.deps.sessions(), login?.origin, cookie);
        const prepared = IdentityReplies.value(await held.prepare(login));
        return json(200, {
          cookie,
          state: prepared.state,
          expiresAt: prepared.expiresAt,
          authorizationUrl: this.deps.origin + '/authorize?request=' + prepared.nonce,
        });
      }
      if (sub === '/browser/complete') {
        const callback = input.input as IIdentityBrowserCallback;
        const held = await browserSession(this.deps.sessions(), callback?.origin, callback?.cookie);
        return json(200, IdentityReplies.value(await held.complete(callback.state, callback.code)));
      }
      if (sub === '/browser/access') {
        if (typeof input.origin !== 'string' || typeof input.cookie !== 'string') throw new IdentityError('INVALID_REQUEST');
        const held = await browserSession(this.deps.sessions(), input.origin, input.cookie);
        return json(200, { accessToken: IdentityReplies.value(await held.access()) });
      }
      if (sub === '/browser/revoke') {
        if (typeof input.origin !== 'string' || typeof input.cookie !== 'string') throw new IdentityError('INVALID_REQUEST');
        const held = await browserSession(this.deps.sessions(), input.origin, input.cookie);
        const personId = this.deps.revokeUpstream ? await this.personIdOf(held) : null;
        const revoked = IdentityReplies.value(await held.revoke());
        if (personId && this.deps.revokeUpstream) {
          await this.deps.revokeUpstream(personId).catch(() => undefined);
        }
        return json(200, { revoked });
      }
      if (typeof input.token !== 'string') throw new IdentityError('INVALID_PASS');
      if (typeof input.projectId !== 'string') throw new IdentityError('INVALID_REQUEST');
      const runtime = this.deps.runtime();
      return json(200, await invitationCommand(this.deps.invitations(input.token), input.projectId, input.command, runtime.devices.originOf()));
    } catch (error) {
      return errorResponse(error);
    }
  }
}
