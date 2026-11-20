import { IdentityError } from '@mosetta/identity';
import type { IIdentityRequestCaller, IdentityRequestAccess, IIdentityPrivatePort, TIdentityInvocationFactory } from '@mosetta/identity';
import type { IMembership, IPerson, IProjectRegistry, IUserRef } from '@mosetta/tenancy';
import { identityConsumerOf } from './consumer';
import type { IIdentityConsumerEnv } from './consumer';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, PUBLISH_TARGET_HEADER, SERVICE_CALL_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { AccessPolicy, PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';

/** Trusted API-only transport; never give this request-local port to a tile. */
export interface IApiIdentity {
  person(): Promise<IPerson>;
  caller(projectId: string, options?: { readonly fresh?: boolean }): Promise<IIdentityRequestCaller>;
  bindInvocation<T extends IIdentityPrivatePort>(create: TIdentityInvocationFactory<T>): Promise<T | null>;
  sites(registry: IProjectRegistry, user: IUserRef): Promise<readonly IMembership[]>;
  forward(request: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}

const ROUTING = [IDENTITY_HEADER, SITE_HEADER, SERVICE_CALL_HEADER, BLOCK_GIVEN_HEADER, PROJECT_ACCESS_HEADER, PUBLISH_TARGET_HEADER, DRAFT_ACCESS_HEADER];

/** Only the credential is frozen; every decision goes through the consumer's original deadline. */
export class IdentityApiAccess implements IApiIdentity {
  private readonly original: Request;

  private consumer: IdentityRequestAccess | null = null;

  constructor(request: Request, private readonly env: IIdentityConsumerEnv, private readonly destinations: { readonly projectsDomain?: string } = {}) {
    this.original = new Request(request.url, { headers: new Headers(request.headers) });
  }

  private access(): IdentityRequestAccess {
    this.consumer ??= identityConsumerOf(this.env);
    return this.consumer;
  }

  async person(): Promise<IPerson> {
    const found = await this.access().cachedIdentity(this.original);
    if (!found) throw new IdentityError('INVALID_PASS');
    return found.person;
  }

  async caller(projectId: string, options?: { readonly fresh?: boolean }): Promise<IIdentityRequestCaller> {
    const found = await this.access().caller(this.original, projectId, options);
    if (!found) throw new IdentityError('INVALID_PASS');
    if (found.current.projectId !== projectId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return found;
  }

  bindInvocation<T extends IIdentityPrivatePort>(create: TIdentityInvocationFactory<T>): Promise<T | null> {
    // Code I/O and palette registration each verify the same credential family and project against primary SQL.
    return this.access().bindInvocation(this.original, create, { freshProfile: false });
  }

  async sites(registry: IProjectRegistry, user: IUserRef): Promise<readonly IMembership[]> {
    const person = await this.person();
    if (person.id !== user.id) throw new IdentityError('FORBIDDEN');
    const visible: IMembership[] = [];
    for (const listed of await registry.listFor(person)) {
      const project = await registry.byId(listed.project.id);
      if (!project || project.status !== 'active' || project.ready !== true || project.mode !== 'shared') continue;
      const { current } = await this.caller(project.id);
      const policy = new AccessPolicy(project.id, current.scopeIds);
      if (!current.may.some(({ permission, scopeId }) => policy.can(current, permission === '*' ? 'content.read' : permission, scopeId))) continue;
      // Newly added human roles never become a program's authority or a template to expand.
      visible.push({ ...listed, project, grants: [] });
    }
    return visible;
  }

  forward(request: Request, send: (request: Request) => Promise<Response>): Promise<Response> {
    const target = new URL(request.url);
    const shared = this.destinations.projectsDomain;
    const installation = target.origin === new URL(this.original.url).origin || shared && target.hostname.endsWith('.' + shared) && !target.port;
    if (!installation || target.protocol !== 'https:' || target.username || target.password) throw new IdentityError('FORBIDDEN');
    const headers = new Headers(request.headers);
    for (const header of ROUTING) headers.delete(header);
    return this.access().forward(this.original, new Request(request, { headers }), send);
  }
}

export function apiIdentityFailure(error: unknown, request?: Request): Response | null {
  if (!(error instanceof IdentityError)) return null;
  return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status,
    headers: { 'cache-control': 'no-store', ...(error.status === 401 ? { 'www-authenticate': `Bearer error="invalid_token"${request ? `, resource_metadata="${new URL('/.well-known/oauth-protected-resource/mcp', request.url)}"` : ''}` } : {}) } });
}

/** Public metadata obtains no credential and never reads an identity binding. */
export function apiIdentityDiscovery(request: Request, issuer: string | null): Response | null {
  const url = new URL(request.url);
  if (!['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(url.pathname)) return null;
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
  if (!issuer) return Response.json({ error: { code: 'INVALID_CONFIG' } }, { status: 500 });
  return Response.json({ resource: url.origin + '/mcp', authorization_servers: [issuer], bearer_methods_supported: ['header'] },
    { headers: { 'cache-control': 'public, max-age=300' } });
}

/** Headers accept ByteString; ASCII JSON round-trips Unicode display metadata. */
export function apiCallerJson(caller: IIdentityRequestCaller): string {
  const { person, proof, current } = caller;
  return JSON.stringify({ ...person, kind: proof.kind, sessionId: proof.sessionId, tokenId: proof.tokenId, through: [...proof.via], may: current.may })
    .replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
