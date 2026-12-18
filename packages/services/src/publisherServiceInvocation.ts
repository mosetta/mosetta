import { isValidPackageName } from '@mosetta/core/naming';
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import { hostMediaPath } from '@mosetta/media/host';
import { AccessPolicy, ProjectAccess, ProjectAllowances } from '@mosetta/server-action/access';
import {
  BLOCK_GIVEN_HEADER,
  fullServerTileId,
  HostContextCodec,
  IDENTITY_HEADER,
  SITE_HEADER,
} from '@mosetta/server-action/core';
import type { ICallerFetch, ISiteCode } from '@mosetta/server-action/core';
import {
  CODE_GRANT,
  MEDIA_GRANT,
  PREVIEWS_GRANT,
  REPOSITORIES_GRANT,
  SERVICE_BLOCK_MAX,
  ServiceProtocolCodec,
} from './protocol';
import type { IServiceActionAddress } from './protocol';
import { assertValidServiceOrigin, stripServiceRequestHeaders } from './serviceInvocation';
import type { IServiceInvocationPlan, IServicePublisherPorts, TServiceRun } from './serviceInvocation';

interface IFreshService {
  readonly caller: IIdentityRequestCaller;
  readonly grants: readonly (readonly string[])[];
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,40})?$/;
const SOURCE_OPS = new Set(['sources', 'check', 'draft', 'release', 'lock', 'released']);
const BUILT_OPS = new Set(['plan', 'push', 'draft', 'drafts']);
const HOST_DOORS = new Map<string, { readonly grant: string; readonly methods: readonly string[] }>([
  ['/__mosetta__/preview/share', { grant: PREVIEWS_GRANT, methods: ['POST'] }],
  ['/__mosetta__/repositories', { grant: REPOSITORIES_GRANT, methods: ['GET'] }],
]);

function tailAfterPalette(pathname: string, kind: string, palette: string): string | null {
  for (const seg of [palette, encodeURIComponent(palette)]) {
    const prefix = `${kind}${seg}/`;
    if (pathname.startsWith(prefix)) return pathname.slice(prefix.length);
  }
  return null;
}

function codeCallbackOperation(pathname: string, palette: string, method: string): 'code.edit' | 'code.release' | null {
  const srcOp = tailAfterPalette(pathname, '/v1/palettes/', palette);
  if (srcOp && SOURCE_OPS.has(srcOp)) {
    const ok = srcOp === 'sources' ? (method === 'GET' || method === 'POST') : method === (srcOp === 'released' ? 'GET' : 'POST');
    return ok ? (srcOp === 'release' ? 'code.release' : 'code.edit') : null;
  }
  if (method !== 'POST') return null;
  const builtOp = tailAfterPalette(pathname, '/v1/code/palettes/', palette);
  if (builtOp && BUILT_OPS.has(builtOp)) return builtOp === 'plan' || builtOp === 'push' ? 'code.release' : 'code.edit';
  return pathname === `/v1/builds/palettes/${palette}` || pathname === `/v1/builds/palettes/${encodeURIComponent(palette)}` ? 'code.edit' : null;
}
const PERSONAL_MEMORY_ACTIONS = new Set([
  'listConversations',
  'readConversation',
  'keepConversation',
  'removeConversation',
  'takeTask',
]);

function validatePlan(plan: IServiceInvocationPlan): IServiceInvocationPlan {
  assertValidServiceOrigin(plan.consumerOrigin);
  assertValidServiceOrigin(plan.publisherOrigin);
  const grant = ServiceProtocolCodec.grantOf(plan.grant);
  if (
    !ProjectAllowances.isId(plan.consumerProjectId)
    || !ProjectAllowances.isId(plan.installation)
    || !isValidPackageName(plan.brand)
    || !VERSION_RE.test(plan.version)
    || !grant
    || (plan.block !== null && (typeof plan.block !== 'string' || plan.block.length > SERVICE_BLOCK_MAX))
  ) {
    throw new IdentityError('INVALID_CONFIG');
  }
  return { ...plan, grant };
}

function validateDelegatedCaller(caller: IIdentityRequestCaller, consumerProjectId: string): void {
  const { proof, person, current } = caller;
  if (proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
  if (!Number.isSafeInteger(current.expiresAtMs) || (current.cacheable && current.expiresAtMs <= Date.now())) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const matchesIds = person.id === proof.personId
    && current.personId === proof.personId
    && current.sessionId === proof.sessionId
    && current.tokenId === proof.tokenId
    && current.projectId === consumerProjectId;
  const allowancesValid = current.may.length > 0
    && current.may.every((allowance) => allowance.permission !== '*' && allowance.projectId === current.projectId);
  if (proof.kind !== 'delegated' || current.kind !== 'delegated' || !matchesIds || !allowancesValid) {
    throw new IdentityError('FORBIDDEN');
  }
}

function escapeNonAscii(value: string): string {
  return value.replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Pure per-event admission logic used inside the Root-owned private publisher entrypoint. */
export class PublisherServiceInvocation {
  readonly plan: IServiceInvocationPlan;

  constructor(plan: IServiceInvocationPlan, private readonly ports: IServicePublisherPorts) {
    this.plan = validatePlan(plan);
  }

  private async fresh(): Promise<IFreshService> {
    const [installation, connection, caller] = await Promise.all([
      this.ports.installations.byId(this.plan.installation),
      this.ports.connection(),
      this.ports.caller(),
    ]);
    const validInstallation = Boolean(
      installation
      && installation.status === 'active'
      && installation.id === this.plan.installation
      && installation.consumer === this.plan.consumerOrigin
      && installation.brand === this.plan.brand
      && installation.version === this.plan.version,
    );
    const validConnection = Boolean(
      connection
      && connection.installation === this.plan.installation
      && connection.brand === this.plan.brand
      && connection.publisher === this.plan.publisherOrigin
      && connection.version === this.plan.version,
    );
    if (!validInstallation || !validConnection) throw new IdentityError('FORBIDDEN');
    validateDelegatedCaller(caller, this.plan.consumerProjectId);
    return { caller, grants: [this.plan.grant, connection!.grant, installation!.grant] };
  }

  /** An uncacheable answer is usable only for its fresh call, never carried over an awaited operation. */
  private async beforeUse(fresh: IFreshService): Promise<IFreshService> {
    if (!fresh.caller.current.cacheable) return this.fresh();
    if (fresh.caller.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
    if (fresh.caller.current.expiresAtMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return fresh;
  }

  private canAccessCode(fresh: IFreshService): boolean {
    const policy = new AccessPolicy(fresh.caller.current.projectId, fresh.caller.current.scopeIds);
    return policy.can(fresh.caller.current, 'code.edit', '*') || policy.can(fresh.caller.current, 'code.release', '*');
  }

  private async code(fresh: IFreshService): Promise<ISiteCode | null> {
    if (!fresh.grants.every((grant) => grant.includes(CODE_GRANT)) || !this.ports.code || !this.canAccessCode(fresh)) return null;
    const code = await this.ports.code();
    if (!code) return null;
    if (code.projectId !== this.plan.consumerProjectId || !isValidPackageName(code.palette)) {
      throw new IdentityError('FORBIDDEN');
    }
    assertValidServiceOrigin(code.api);
    return { api: code.api, palette: code.palette };
  }

  private module(request: Request): IServiceActionAddress {
    const url = new URL(request.url);
    const action = ServiceProtocolCodec.actionOfPath(url.pathname);
    if (
      url.origin !== this.plan.publisherOrigin
      || !action
      || action.brand !== this.plan.brand
      || action.fullId !== fullServerTileId({ namespace: this.plan.brand, name: action.tile, version: this.plan.version })
    ) {
      throw new IdentityError('FORBIDDEN');
    }
    return action;
  }

  async admit(request: Request, run: TServiceRun): Promise<Response> {
    this.module(request);
    await this.fresh();
    const admitted = stripServiceRequestHeaders(request);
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
      const inward = stripServiceRequestHeaders(selected);
      const headers = new Headers(inward.headers);
      headers.set(IDENTITY_HEADER, escapeNonAscii(JSON.stringify({
        via: 'service',
        installation: this.plan.installation,
        site: this.plan.consumerOrigin,
        kind: proof.kind,
        sessionId: proof.sessionId,
        tokenId: proof.tokenId,
        through: [...proof.via],
        person: safe,
      })));
      headers.set(SITE_HEADER, HostContextCodec.encodeSite({
        origin: this.plan.consumerOrigin,
        ...(code && fresh.grants.every((grant) => grant.includes(CODE_GRANT)) && this.canAccessCode(fresh) ? { code } : {}),
      }));
      return { ...resources, request: ProjectAccess.withContext(new Request(inward, { headers }), access), callerOutbound };
    });
  }

  private authorizeCodeCallback(request: Request, url: URL, context: { readonly fresh: IFreshService; readonly code: ISiteCode }): void {
    const { fresh, code } = context;
    if (!fresh.grants.every((set) => set.includes(CODE_GRANT))) throw new IdentityError('FORBIDDEN');
    const operation = codeCallbackOperation(url.pathname, code.palette, request.method);
    if (!operation) throw new IdentityError('FORBIDDEN');
    const policy = new AccessPolicy(fresh.caller.current.projectId, fresh.caller.current.scopeIds);
    if (!policy.can(fresh.caller.current, operation, '*')) throw new IdentityError('FORBIDDEN');
  }

  private authorizeDoorCallback(request: Request, url: URL, fresh: IFreshService): void {
    const { pathname } = url;
    const media = hostMediaPath(pathname) && this.ports.contentAllowed?.()
      ? { grant: MEDIA_GRANT, methods: pathname.startsWith('/__mosetta__/media/resource/') ? ['GET', 'HEAD'] : ['POST'] }
      : undefined;
    const door = HOST_DOORS.get(pathname) ?? media;
    if (!door || !door.methods.includes(request.method) || !fresh.grants.every((set) => set.includes(door.grant))) {
      throw new IdentityError('FORBIDDEN');
    }
  }

  private async dispatchReadCallback(
    request: Request,
    url: URL,
    context: { readonly fresh: IFreshService; readonly send: ICallerFetch },
  ): Promise<Response | null> {
    if (request.method !== 'GET') return null;
    const { fresh, send } = context;
    if (url.pathname === '/__mosetta__/project') {
      return send.fetch(stripServiceRequestHeaders(request));
    }
    if (url.pathname === '/__mosetta__/scopes' && fresh.grants.every((grant) => ServiceProtocolCodec.grantAllows(grant, '@mosetta/editor', 'content'))) {
      return send.fetch(stripServiceRequestHeaders(request));
    }
    if (url.pathname === '/api/server-action/') {
      let answer = await send.fetch(stripServiceRequestHeaders(request));
      for (const grant of fresh.grants) answer = await ServiceProtocolCodec.grantedListing(answer, grant);
      return answer;
    }
    return null;
  }

  private async dispatchConsumerCallback(request: Request, url: URL, context: { readonly fresh: IFreshService; readonly send: ICallerFetch }): Promise<Response> {
    const { fresh, send } = context;
    if (url.pathname === PROJECT_MEMORY_PATH || url.pathname === CONTENT_COMMAND_PATH) {
      const tile = url.pathname === PROJECT_MEMORY_PATH ? 'memory' : 'content';
      const allowed = fresh.grants.every((grant) => ServiceProtocolCodec.grantAllows(grant, '@mosetta/editor', tile));
      if (request.method !== 'POST' || !this.ports.contentAllowed?.() || !allowed) {
        throw new IdentityError('FORBIDDEN');
      }
      return send.fetch(stripServiceRequestHeaders(request));
    }
    const readHandled = await this.dispatchReadCallback(request, url, context);
    if (readHandled) return readHandled;
    const action = ServiceProtocolCodec.actionOfPath(url.pathname);
    if (action) {
      const allowed = fresh.grants.every((grant) => ServiceProtocolCodec.grantAllows(grant, action.brand, action.tile));
      if (
        request.method !== 'POST'
        || (action.tile === 'memory' && PERSONAL_MEMORY_ACTIONS.has(action.action))
        || !allowed
      ) {
        throw new IdentityError('FORBIDDEN');
      }
      return send.fetch(stripServiceRequestHeaders(request));
    }
    this.authorizeDoorCallback(request, url, fresh);
    return send.fetch(stripServiceRequestHeaders(request));
  }

  /** Install this guard inside the Root-owned callback WorkerEntrypoint; never serialize this class as a port. */
  async callback(request: Request, send: ICallerFetch): Promise<Response> {
    let fresh = await this.fresh();
    if (request.headers.has('authorization') || request.headers.has('cookie')) {
      throw new IdentityError('FORBIDDEN');
    }
    const url = new URL(request.url);
    if (url.username || url.password || url.hash) throw new IdentityError('FORBIDDEN');
    const code = await this.code(fresh);
    fresh = await this.beforeUse(fresh);
    if (code && url.origin === code.api) {
      this.authorizeCodeCallback(request, url, { fresh, code });
      return send.fetch(stripServiceRequestHeaders(request));
    }
    if (url.origin !== this.plan.consumerOrigin) throw new IdentityError('FORBIDDEN');
    return this.dispatchConsumerCallback(request, url, { fresh, send });
  }
}
