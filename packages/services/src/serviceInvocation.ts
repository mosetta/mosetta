import { hostMediaPath } from '@mosetta/media/host';
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import { AccessPolicy, ProjectAccess, ProjectAllowances, PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { BLOCK_GIVEN_HEADER, BLOCK_HEADER, BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, IDENTITY_HEADER,
  PUBLISH_TARGET_HEADER, SERVICE_CALL_HEADER, SITE_HEADER, encodeSite, fullServerTileId } from '@mosetta/server-action/core';
import type { ICallerFetch, ISiteCode } from '@mosetta/server-action/core';
import type { IExecutionTarget, IRequestExecution, TRequestExecution } from '@mosetta/server/factoryGate';
import { actionOfPath, CODE_GRANT, grantAllows, grantOf, grantedListing, MEDIA_GRANT, PREVIEWS_GRANT, REPOSITORIES_GRANT } from './protocol';
import type { IServiceConnection, IServiceConnections, IInstallations } from './protocol';

export type TServiceRun = (request: Request, executionOverride?: TRequestExecution) => Promise<Response>;

/** These are selectors, never human claims. The Root transport derives authority from its original pass. */
export interface IServiceSelection {
  readonly brand: string;
  readonly installation: string;
  readonly publisher: string;
  readonly block: string | null;
}

/** Stored only in a trusted event closure, never a public route or serialized module environment. */
export interface IServiceInvocationPort {
  invoke(request: Request, selected: IServiceSelection): Promise<Response>;
}

/** Data-only invocation bounds. Raw credentials remain in Root-owned WorkerEntrypoint props. */
export interface IServiceInvocationPlan {
  readonly consumerOrigin: string;
  readonly consumerProjectId: string;
  readonly publisherOrigin: string;
  readonly brand: string;
  readonly version: string;
  readonly installation: string;
  readonly grant: readonly string[];
  readonly block: string | null;
}

export interface IServiceDispatchTransport {
  /** Mint a bounded delegated child from the selected parent, then dispatch through the private Fetcher. */
  dispatch(request: Request, plan: IServiceInvocationPlan): Promise<Response>;
}

const stripped = [IDENTITY_HEADER, PROJECT_ACCESS_HEADER, SITE_HEADER, SERVICE_CALL_HEADER, BLOCK_GIVEN_HEADER,
  BLOCK_HEADER, BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, PUBLISH_TARGET_HEADER,
  'x-mosetta-vouched', 'x-mosetta-service-person', 'x-mosetta-service-site', 'x-mosetta-service-code', 'x-mosetta-service-block'];

function originOf(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.origin === raw && !url.username && !url.password && ['https:', 'http:'].includes(url.protocol)) return raw;
  } catch { /* Refuse malformed server-side configuration. */ }
  throw new IdentityError('INVALID_CONFIG');
}

function clean(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of [...stripped, 'authorization', 'cookie']) headers.delete(name);
  return new Request(request, { headers, redirect: 'manual' });
}

/** Consumer-side connection selection is reread; no MSI key or human header enters the outgoing request. */
export class ConsumerServiceInvocation implements IServiceInvocationPort {
  constructor(private readonly consumerOrigin: string, private readonly consumerProjectId: string,
    private readonly connections: IServiceConnections, private readonly transport: IServiceDispatchTransport) {
    originOf(consumerOrigin);
    if (!ProjectAllowances.isId(consumerProjectId)) throw new IdentityError('INVALID_CONFIG');
  }

  async invoke(request: Request, selected: IServiceSelection): Promise<Response> {
    const current = await this.connections.get(selected.brand);
    const action = actionOfPath(new URL(request.url).pathname);
    if (!current || current.brand !== selected.brand || current.installation !== selected.installation
      || current.publisher !== selected.publisher || !action || action.brand !== current.brand
      || action.fullId !== fullServerTileId({ namespace: current.brand, name: action.tile, version: current.version })) throw new IdentityError('FORBIDDEN');
    originOf(current.publisher);
    if (new URL(request.url).origin !== this.consumerOrigin) throw new IdentityError('FORBIDDEN');
    const target = new Request(new URL(new URL(request.url).pathname + new URL(request.url).search, current.publisher), clean(request));
    return this.transport.dispatch(target, { consumerOrigin: this.consumerOrigin, consumerProjectId: this.consumerProjectId,
      publisherOrigin: current.publisher, brand: current.brand, version: current.version, installation: current.installation,
      grant: [...current.grant], block: selected.block });
  }
}

export interface IServicePublisherPorts {
  readonly installations: IInstallations;
  /** Authoritative consumer connection reader through a trusted private port, evaluated on every operation. */
  connection(): Promise<IServiceConnection | null>;
  /** Real Root verification/current of the child; no HTTP metadata is accepted as this result. */
  caller(): Promise<IIdentityRequestCaller>;
  /** A native ctx.exports WorkerEntrypoint Fetcher, freshly bound to this invocation. */
  callback(target: IExecutionTarget): Promise<ICallerFetch>;
  contentAllowed?(): boolean;
  /** The consumer's actual registry-bound code target, not a namespace supplied in an action body. */
  code?(): Promise<(ISiteCode & { readonly projectId: string }) | null>;
  /** Publisher resources remain distinct from consumer identity. Root owns their source/SRI policy. */
  resources?(target: IExecutionTarget): Promise<Pick<IRequestExecution, 'store' | 'secrets' | 'database'>>;
}

interface IFreshService {
  readonly caller: IIdentityRequestCaller;
  readonly grants: readonly (readonly string[])[];
}

/** Pure per-event admission logic used inside the Root-owned private publisher entrypoint. */
export class PublisherServiceInvocation {
  readonly plan: IServiceInvocationPlan;

  constructor(plan: IServiceInvocationPlan, private readonly ports: IServicePublisherPorts) {
    originOf(plan.consumerOrigin);
    originOf(plan.publisherOrigin);
    const grant = grantOf(plan.grant);
    if (!ProjectAllowances.isId(plan.consumerProjectId) || !ProjectAllowances.isId(plan.installation)
      || !/^[a-z][a-z0-9-]{0,54}$/.test(plan.brand) || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,40})?$/.test(plan.version) || !grant
      || plan.block !== null && (typeof plan.block !== 'string' || plan.block.length > 48 * 1024)) throw new IdentityError('INVALID_CONFIG');
    this.plan = { ...plan, grant };
  }

  private async fresh(): Promise<IFreshService> {
    const [installation, connection, caller] = await Promise.all([
      this.ports.installations.byId(this.plan.installation), this.ports.connection(), this.ports.caller(),
    ]);
    if (!installation || installation.status !== 'active' || installation.id !== this.plan.installation
      || installation.consumer !== this.plan.consumerOrigin || installation.brand !== this.plan.brand || installation.version !== this.plan.version
      || !connection || connection.installation !== this.plan.installation || connection.brand !== this.plan.brand
      || connection.publisher !== this.plan.publisherOrigin || connection.version !== this.plan.version) throw new IdentityError('FORBIDDEN');
    const { proof, person, current } = caller;
    if (proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
    if (!Number.isSafeInteger(current.expiresAtMs) || current.cacheable && current.expiresAtMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (proof.kind !== 'delegated' || current.kind !== 'delegated' || person.id !== proof.personId
      || current.personId !== proof.personId || current.sessionId !== proof.sessionId || current.tokenId !== proof.tokenId
      || current.projectId !== this.plan.consumerProjectId
      || !current.may.length || current.may.some((allowance) => allowance.permission === '*' || allowance.projectId !== current.projectId)) throw new IdentityError('FORBIDDEN');
    return { caller, grants: [this.plan.grant, connection.grant, installation.grant] };
  }

  /** An uncacheable answer is usable only for its fresh call, never carried over an awaited operation. */
  private async beforeUse(fresh: IFreshService): Promise<IFreshService> {
    if (!fresh.caller.current.cacheable) return this.fresh();
    if (fresh.caller.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
    if (fresh.caller.current.expiresAtMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return fresh;
  }

  private async code(fresh: IFreshService): Promise<ISiteCode | null> {
    if (!fresh.grants.every((grant) => grant.includes(CODE_GRANT)) || !this.ports.code) return null;
    const code = await this.ports.code();
    if (!code) return null;
    if (code.projectId !== this.plan.consumerProjectId || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(code.palette)) throw new IdentityError('FORBIDDEN');
    originOf(code.api);
    return { api: code.api, palette: code.palette };
  }

  private module(request: Request) {
    const url = new URL(request.url);
    const action = actionOfPath(url.pathname);
    if (url.origin !== this.plan.publisherOrigin || !action || action.brand !== this.plan.brand
      || action.fullId !== fullServerTileId({ namespace: this.plan.brand, name: action.tile, version: this.plan.version })) throw new IdentityError('FORBIDDEN');
    return action;
  }

  async admit(request: Request, run: TServiceRun): Promise<Response> {
    this.module(request);
    await this.fresh();
    const admitted = clean(request);
    // Only the private plan can supply this block before the trusted router reads it.
    if (this.plan.block !== null) admitted.headers.set(BLOCK_GIVEN_HEADER, this.plan.block);
    return run(admitted, async (selected, target) => {
      const action = this.module(selected);
      if (target.moduleId !== action.fullId || target.endpoint) throw new IdentityError('FORBIDDEN');
      let fresh = await this.fresh();
      const code = await this.code(fresh);
      const resources = this.ports.resources ? await this.ports.resources(target) : {};
      const callerOutbound = await this.ports.callback(target);
      fresh = await this.beforeUse(fresh);
      const { proof, person, current } = fresh.caller;
      const access = { projectId: current.projectId, scopeIds: current.scopeIds };
      const safe = { ...person, kind: proof.kind, sessionId: proof.sessionId, tokenId: proof.tokenId, through: [...proof.via], may: current.may, access };
      const inward = clean(selected);
      const headers = new Headers(inward.headers);
      headers.set(IDENTITY_HEADER, JSON.stringify({ via: 'service', installation: this.plan.installation, site: this.plan.consumerOrigin,
        kind: proof.kind, sessionId: proof.sessionId, tokenId: proof.tokenId, through: [...proof.via], person: safe })
        .replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`));
      headers.set(SITE_HEADER, encodeSite({ origin: this.plan.consumerOrigin,
        ...(code && fresh.grants.every((grant) => grant.includes(CODE_GRANT)) ? { code } : {}) }));
      return { ...resources, request: ProjectAccess.withContext(new Request(inward, { headers }), access), callerOutbound };
    });
  }

  /** Install this guard inside the Root-owned callback WorkerEntrypoint; never serialize this class as a port. */
  async callback(request: Request, send: ICallerFetch): Promise<Response> {
    let fresh = await this.fresh();
    if (request.headers.has('authorization') || request.headers.has('cookie')) throw new IdentityError('FORBIDDEN');
    const url = new URL(request.url);
    if (url.username || url.password || url.hash) throw new IdentityError('FORBIDDEN');
    const code = await this.code(fresh);
    fresh = await this.beforeUse(fresh);
    const granted = (grant: string) => fresh.grants.every((set) => set.includes(grant));
    if (code && url.origin === code.api) {
      if (!granted(CODE_GRANT)) throw new IdentityError('FORBIDDEN');
      const palette = code.palette;
      const source = new RegExp(`^/v1/palettes/${palette}/(sources|check|draft|release)$`).exec(url.pathname);
      const built = new RegExp(`^/v1/code/palettes/${palette}/(plan|push|draft|drafts)$`).exec(url.pathname);
      const build = url.pathname === `/v1/builds/palettes/${palette}`;
      const readSources = source?.[1] === 'sources' && request.method === 'GET';
      if ((!source && !built && !build) || !readSources && request.method !== 'POST') throw new IdentityError('FORBIDDEN');
      const operation = source?.[1] === 'release' || built && ['plan', 'push'].includes(built[1]) ? 'code.release' : 'code.edit';
      if (!new AccessPolicy(fresh.caller.current.projectId, fresh.caller.current.scopeIds).can(fresh.caller.current, operation, '*')) throw new IdentityError('FORBIDDEN');
      return send.fetch(clean(request));
    }
    if (url.origin !== this.plan.consumerOrigin) throw new IdentityError('FORBIDDEN');
    if (url.pathname === PROJECT_MEMORY_PATH) {
      if (request.method !== 'POST' || !this.ports.contentAllowed?.()
        || !fresh.grants.every((grant) => grantAllows(grant, 'mosetta-editor', 'memory'))) throw new IdentityError('FORBIDDEN');
      return send.fetch(clean(request));
    }
    if (url.pathname === CONTENT_COMMAND_PATH) {
      if (request.method !== 'POST' || !this.ports.contentAllowed?.()
        || !fresh.grants.every((grant) => grantAllows(grant, 'mosetta-editor', 'content'))) throw new IdentityError('FORBIDDEN');
      return send.fetch(clean(request));
    }
    if (url.pathname === '/__mosetta__/project' && request.method === 'GET') return send.fetch(clean(request));
    if (url.pathname === '/__mosetta__/scopes' && request.method === 'GET'
      && fresh.grants.every((grant) => grantAllows(grant, 'mosetta-editor', 'content'))) return send.fetch(clean(request));
    const listing = url.pathname === '/api/server-action/' && request.method === 'GET';
    if (listing) {
      let answer = await send.fetch(clean(request));
      for (const grant of fresh.grants) answer = await grantedListing(answer, grant);
      return answer;
    }
    const action = actionOfPath(url.pathname);
    if (action) {
      const personal = new Set(['listConversations', 'readConversation', 'keepConversation', 'removeConversation', 'takeTask']);
      if (request.method !== 'POST' || action.tile === 'memory' && personal.has(action.action)
        || !fresh.grants.every((grant) => grantAllows(grant, action.brand, action.tile))) throw new IdentityError('FORBIDDEN');
      return send.fetch(clean(request));
    }
    const door = url.pathname === '/__mosetta__/preview/share' ? PREVIEWS_GRANT
      : hostMediaPath(url.pathname) ? MEDIA_GRANT : url.pathname === '/__mosetta__/repositories' ? REPOSITORIES_GRANT : null;
    if (door === MEDIA_GRANT && !this.ports.contentAllowed?.()) throw new IdentityError('FORBIDDEN');
    if (!door || !granted(door) || !(door === REPOSITORIES_GRANT ? request.method === 'GET' : door === MEDIA_GRANT && url.pathname.startsWith('/__mosetta__/media/resource/') ? ['GET', 'HEAD'].includes(request.method) : request.method === 'POST')) throw new IdentityError('FORBIDDEN');
    return send.fetch(clean(request));
  }
}
