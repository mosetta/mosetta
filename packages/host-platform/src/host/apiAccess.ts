import { IdentityError } from '@mosetta/identity';
import type { IIdentityPrivatePort, IIdentityRequestCaller, TIdentityInvocationFactory } from '@mosetta/identity';
import type { IMembership, IPerson, IProjectRegistry, IUserRef } from '@mosetta/tenancy';

/** Trusted API-only transport; never give this request-local port to a tile. */
export interface IApiIdentity {
  person(): Promise<IPerson>;
  caller(projectId: string, options?: { readonly fresh?: boolean }): Promise<IIdentityRequestCaller>;
  bindInvocation<T extends IIdentityPrivatePort>(create: TIdentityInvocationFactory<T>): Promise<T | null>;
  sites(registry: IProjectRegistry, user: IUserRef): Promise<readonly IMembership[]>;
  forward(request: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}

export function apiIdentityFailure(error: unknown, request?: Request): Response | null {
  if (!(error instanceof IdentityError)) return null;
  return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status,
    headers: { 'cache-control': 'no-store', ...(error.status === 401 ? { 'www-authenticate': `Bearer error="invalid_token"${request ? `, resource_metadata="${new URL('/.well-known/oauth-protected-resource/mcp', request.url)}"` : ''}` } : {}) } });
}

/** Headers accept ByteString; ASCII JSON round-trips Unicode display metadata. */
export function apiCallerJson(caller: IIdentityRequestCaller): string {
  const { person, proof, current } = caller;
  return JSON.stringify({ ...person, kind: proof.kind, sessionId: proof.sessionId, tokenId: proof.tokenId, through: [...proof.via], may: current.may })
    .replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
