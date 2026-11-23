import { IdentityError } from '@mosetta/identity';
import type { IIdentityRequestCaller, IdentityRequestAccess, IIdentityPrivatePort, TIdentityInvocationFactory } from '@mosetta/identity';
import type { IMembership, IPerson, IProjectRegistry, IUserRef } from '@mosetta/tenancy';
import type { IApiIdentity } from '@mosetta/host-platform/host';
import { identityConsumerOf } from './consumer';
import type { IIdentityConsumerEnv } from './consumer';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, PUBLISH_TARGET_HEADER, SERVICE_CALL_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { AccessPolicy, PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';

export { apiCallerJson, apiIdentityFailure } from '@mosetta/host-platform/host';
export type { IApiIdentity } from '@mosetta/host-platform/host';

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
    const memberships = await registry.listFor(person);
    const evaluated = await Promise.all(memberships.map(async (listed): Promise<IMembership | null> => {
      if (listed.project.status !== 'active' || listed.project.ready !== true || listed.project.mode !== 'shared') return null;
      const project = await registry.byId(listed.project.id);
      if (!project || project.status !== 'active' || project.ready !== true || project.mode !== 'shared') return null;
      const { current } = await this.caller(project.id);
      const policy = new AccessPolicy(project.id, current.scopeIds);
      if (!current.may.some(({ permission, scopeId }) => policy.can(current, permission === '*' ? 'content.read' : permission, scopeId))) return null;
      // Newly added human roles never become a program's authority or a template to expand.
      return { ...listed, project, grants: [] };
    }));
    return evaluated.filter((entry): entry is IMembership => entry !== null);
  }

  /** Targeted single-site access check without enumerating all projects of the caller. */
  async hasSiteAccess(registry: IProjectRegistry, user: IUserRef, subdomain: string): Promise<boolean> {
    const person = await this.person();
    if (person.id !== user.id) throw new IdentityError('FORBIDDEN');
    const project = await registry.bySubdomain(subdomain);
    if (!project || project.status !== 'active' || project.ready !== true || project.mode !== 'shared') return false;
    const { current } = await this.caller(project.id);
    const policy = new AccessPolicy(project.id, current.scopeIds);
    return current.may.some(({ permission, scopeId }) => policy.can(current, permission === '*' ? 'content.read' : permission, scopeId));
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

/** Public metadata obtains no credential and never reads an identity binding. */
export function apiIdentityDiscovery(request: Request, issuer: string | null): Response | null {
  const url = new URL(request.url);
  if (!['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(url.pathname)) return null;
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
  if (!issuer) return Response.json({ error: { code: 'INVALID_CONFIG' } }, { status: 500 });
  return Response.json({ resource: url.origin + '/mcp', authorization_servers: [issuer], bearer_methods_supported: ['header'] },
    { headers: { 'cache-control': 'public, max-age=300' } });
}
