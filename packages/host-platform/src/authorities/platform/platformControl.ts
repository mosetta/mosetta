import { AccessPolicy } from '@mosetta/identity/authorization';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityPersonAccess, IIdentityRequestCaller } from '@mosetta/identity';
import { PLATFORM_CONTROL_ORIGIN } from '@mosetta/server-action/server';
import type { IPlatformMoveIn, IPlatformSite, IPlatformSiteIcon, IPlatformStartSchemas, TPlatformStartCommand } from '@mosetta/server-action/server';
import type { IProjectRecord } from '@mosetta/tenancy';
import { HostPlatformError } from '../../errors';
import { ProjectPermissionsUnavailable } from '../../permissions/projectPermissions';
import { accountOf } from '../../platform/provisioning';
import type { IProvisioning } from '../../platform/provisioning';
import { logTelemetry, safeErrorOf } from '../../platform/telemetry';
import type { PlatformGithub } from './platformGithub';

/** Narrow start-flow executor port so ./authorities remains free of AI SDK dependencies. */
export interface IPlatformStartPort {
  execute(command: TPlatformStartCommand, input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

/** Raised when a Root platform control operation is refused with a domain error code and HTTP status. */
export class PlatformControlFailure extends HostPlatformError {
  readonly code: string;

  override readonly status: number;

  constructor(code: string, status = 409) {
    super({
      appErrorType: `PLATFORM_CONTROL_${code}`,
      message: 'The platform operation could not be completed.',
      status,
      exposure: 'public',
    });
    this.code = code;
    this.status = status;
  }
}

export interface IPlatformControlRuntime {
  readonly hostProjectId: string;
  readonly cabinetProjectId: string;
  readonly provisioning: IProvisioning;
  /** Root event-local self quota; available to interactive sessions or program grants with `site.create`. */
  interactiveQuota?(): Promise<{ readonly owned: number; readonly limit: number }>;
  /** Returns true when the caller may create sites (interactive session or root program grant with `site.create`). */
  canCreateSite?(): Promise<boolean>;
  identity(): Promise<IIdentityPersonAccess | null>;
  project(projectId: string): Promise<IIdentityRequestCaller | null>;
  readonly github?: Pick<PlatformGithub, 'status' | 'repositories' | 'go' | 'done'>;
  readonly start?: IPlatformStartPort;
  readonly startSchemas?: IPlatformStartSchemas;
  siteIcon?(projectId: string, ask: Omit<IPlatformSiteIcon, 'projectId'>): Promise<{ readonly icon: string | null }>;
  moveIn?(...args: [identity: IIdentityPersonAccess, requestId: string, subdomain: string, onboarding: Readonly<Record<string, unknown>>]): Promise<IPlatformMoveIn>;
  /** Root-only session/quota/credential-fenced creation. Absent until that physical port is ready. */
  create?(identity: IIdentityPersonAccess, requestId: string, subdomain: string): Promise<IPlatformSite>;
  /** Root-only physical lifecycle. No fallback to legacy unbounded external deletion. */
  remove?(identity: IIdentityPersonAccess, project: IProjectRecord, confirm: string): Promise<void>;
}

const START_COMMANDS = ['scout', 'look', 'transcribe', 'nextQuestion', 'understand', 'plan'] as const;
const VALID_ROUTES = new Set<string>([
  '/account', '/create', '/remove', '/move-in', '/site-icon',
  '/github/status', '/github/repositories', '/github/go', '/github/done',
  ...START_COMMANDS.map((name) => `/start/${name}`),
]);
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const reply = (status: number, value: unknown): Response => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const refusal = (status: number, code: string): Response => reply(status, { error: { code } });
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value);
const isNullableText = (value: unknown, max: number): value is string | null => value === null || (typeof value === 'string' && value.length <= max);

/** Fetch-only controller for a Root-created native invocation. Public HTTP never selects this runtime. */
export class PlatformControl {
  #proof: string | null = null;

  constructor(private readonly runtime: IPlatformControlRuntime) {}

  #same(identity: IIdentityPersonAccess): void {
    if (identity.person.id !== identity.proof.personId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const proof = JSON.stringify(identity.proof);
    if (this.#proof !== null && this.#proof !== proof) throw new IdentityError('INVALID_PASS');
    this.#proof = proof;
  }

  async #availableProject(identity: IIdentityPersonAccess, target: IProjectRecord): Promise<IIdentityRequestCaller | null> {
    const access = await this.runtime.project(target.id);
    if (!access) return null;
    this.#same(access);
    if (JSON.stringify(access.proof) !== JSON.stringify(identity.proof) || access.current.projectId !== target.id
      || access.current.personId !== identity.person.id || access.current.kind !== identity.proof.kind
      || access.current.sessionId !== identity.proof.sessionId || access.current.tokenId !== identity.proof.tokenId
      || access.current.audience !== identity.proof.audience || access.current.grantId !== identity.proof.grantId) {
      throw new IdentityError('INVALID_PASS');
    }
    return access;
  }

  async #handleAccount(identity: IIdentityPersonAccess, input: Record<string, unknown>): Promise<Response> {
    if (Object.keys(input).length) return refusal(400, 'INVALID_REQUEST');
    const quotaAllowed = identity.proof.kind === 'session' || Boolean(await this.runtime.canCreateSite?.());
    const quota = quotaAllowed && this.runtime.interactiveQuota ? await this.runtime.interactiveQuota() : undefined;
    let checked = 0;
    const unavailable: ProjectPermissionsUnavailable[] = [];
    const account = await accountOf(this.runtime.provisioning, identity.person, async (target) => {
      checked += 1;
      try {
        const access = await this.#availableProject(identity, target);
        return access?.current.may.length ? access.current.may : null;
      } catch (error) {
        if (!(error instanceof ProjectPermissionsUnavailable)) throw error;
        // safe: one project's unavailable catalogue must not hide every other healthy site in POST /account;
        // the affected project stays fail-closed (omitted here, and mutations still fail with 503)
        unavailable.push(error);
        logTelemetry('warn', 'platform.account.project_permissions_unavailable', {
          projectId: target.id,
          subdomain: target.subdomain,
          error: safeErrorOf(error),
        });
        return null;
      }
    }, quota);
    if (checked > 0 && unavailable.length === checked) throw unavailable[0];
    const rechecked = await this.runtime.identity();
    if (!rechecked) throw new IdentityError('INVALID_PASS');
    this.#same(rechecked);
    return reply(200, account);
  }

  async #handleGithub(identity: IIdentityPersonAccess, step: string, input: Record<string, unknown>): Promise<Response> {
    if (identity.proof.kind !== 'session') return refusal(403, 'FORBIDDEN');
    const github = this.runtime.github;
    if (!github) return refusal(503, 'PLATFORM_UNAVAILABLE');
    if (step === 'status' || step === 'repositories') {
      if (Object.keys(input).length) return refusal(400, 'INVALID_REQUEST');
      return reply(200, step === 'status' ? await github.status() : await github.repositories());
    }
    if (Object.keys(input).length !== 3 || !isNullableText(input.state, 4096)) return refusal(400, 'INVALID_REQUEST');
    if (step === 'go') {
      if (!['connect', 'add', 'setup'].includes(String(input.step)) || !isNullableText(input.back, 2048)) return refusal(400, 'INVALID_REQUEST');
      return reply(200, await github.go({ step: input.step as 'connect' | 'add' | 'setup', back: input.back, state: input.state }));
    }
    if (!isNullableText(input.code, 512) || !isNullableText(input.setupAction, 64)) return refusal(400, 'INVALID_REQUEST');
    return reply(200, await github.done({ code: input.code, state: input.state, setupAction: input.setupAction }));
  }

  async #handleStart(identity: IIdentityPersonAccess, command: TPlatformStartCommand, input: Record<string, unknown>): Promise<Response> {
    if (identity.proof.kind !== 'session') return refusal(403, 'FORBIDDEN');
    if (!this.runtime.start || !this.runtime.startSchemas) return refusal(503, 'PLATFORM_UNAVAILABLE');
    if (!this.runtime.startSchemas[command].safeParse(input).success) return refusal(400, 'INVALID_REQUEST');
    return reply(200, await this.runtime.start.execute(command, input));
  }

  async #handleMoveIn(identity: IIdentityPersonAccess, input: Record<string, unknown>): Promise<Response> {
    if (identity.proof.kind !== 'session') return refusal(403, 'FORBIDDEN');
    if (Object.keys(input).length !== 3 || !isUuid(input.requestId) || typeof input.subdomain !== 'string' || input.subdomain.length > 64
      || !input.onboarding || typeof input.onboarding !== 'object' || Array.isArray(input.onboarding)) return refusal(400, 'INVALID_REQUEST');
    if (!this.runtime.moveIn) return refusal(503, 'PLATFORM_UNAVAILABLE');
    return reply(200, await this.runtime.moveIn(identity, input.requestId, input.subdomain, input.onboarding as Record<string, unknown>));
  }

  async #handleCreate(identity: IIdentityPersonAccess, input: Record<string, unknown>): Promise<Response> {
    if (Object.keys(input).length !== 2 || !isUuid(input.requestId) || typeof input.subdomain !== 'string' || input.subdomain.length > 64) {
      return refusal(400, 'INVALID_REQUEST');
    }
    if (identity.proof.kind !== 'session' && !(await this.runtime.canCreateSite?.())) return refusal(403, 'FORBIDDEN');
    if (!this.runtime.create) return refusal(501, 'PLATFORM_UNAVAILABLE');
    return reply(200, await this.runtime.create(identity, input.requestId, input.subdomain));
  }

  async #handleSiteIcon(input: Record<string, unknown>): Promise<Response> {
    if (!this.runtime.siteIcon) return refusal(503, 'PLATFORM_UNAVAILABLE');
    const { projectId, ...ask } = input;
    if (typeof projectId !== 'string' || !projectId || projectId.length > 512) return refusal(400, 'INVALID_REQUEST');
    return reply(200, await this.runtime.siteIcon(projectId, ask));
  }

  async #handleRemove(identity: IIdentityPersonAccess, input: Record<string, unknown>): Promise<Response> {
    if (Object.keys(input).length !== 2 || typeof input.id !== 'string' || typeof input.confirm !== 'string'
      || input.id.length > 512 || input.confirm.length > 64) return refusal(400, 'INVALID_REQUEST');
    const target = await this.runtime.provisioning.registry.byId(input.id);
    if (!target || !['active', 'deleting'].includes(target.status)) return refusal(404, 'NO_SUCH_PROJECT');
    if (target.status === 'active' && !this.runtime.remove) {
      const access = await this.#availableProject(identity, target);
      if (!access) throw new IdentityError('FORBIDDEN');
      if (!new AccessPolicy(target.id, access.current.scopeIds).can(access.current, 'site.remove', '*')) return refusal(403, 'FORBIDDEN');
    }
    if (!this.runtime.remove) return refusal(501, 'PLATFORM_UNAVAILABLE');
    await this.runtime.remove(identity, target, input.confirm);
    return reply(200, {});
  }

  async #dispatch(pathname: string, identity: IIdentityPersonAccess, input: Record<string, unknown>): Promise<Response> {
    if (pathname === '/account') return this.#handleAccount(identity, input);
    if (pathname === '/site-icon') return this.#handleSiteIcon(input);
    if (pathname.startsWith('/github/')) return this.#handleGithub(identity, pathname.slice('/github/'.length), input);
    if (pathname.startsWith('/start/')) return this.#handleStart(identity, pathname.slice('/start/'.length) as TPlatformStartCommand, input);
    if (pathname === '/move-in') return this.#handleMoveIn(identity, input);
    if (pathname === '/create') return this.#handleCreate(identity, input);
    return this.#handleRemove(identity, input);
  }

  async #parseControlRequest(request: Request, url: URL): Promise<Record<string, unknown> | Response> {
    if (url.origin !== PLATFORM_CONTROL_ORIGIN || !VALID_ROUTES.has(url.pathname) || url.search || url.hash) return refusal(404, 'NO_SUCH_OPERATION');
    if (request.method !== 'POST') return refusal(405, 'METHOD_NOT_ALLOWED');
    if (request.headers.has('authorization') || request.headers.has('cookie')) return refusal(400, 'INVALID_REQUEST');
    const value: unknown = await request.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return refusal(400, 'INVALID_REQUEST');
    return value as Record<string, unknown>;
  }

  async #requireActiveCabinet(): Promise<boolean> {
    if (!this.runtime.cabinetProjectId || this.runtime.hostProjectId !== this.runtime.cabinetProjectId) return false;
    const cabinet = await this.runtime.provisioning.registry.byId(this.runtime.cabinetProjectId);
    return Boolean(cabinet && cabinet.id === this.runtime.cabinetProjectId && cabinet.status === 'active' && cabinet.ready === true);
  }

  async fetch(request: Request): Promise<Response> {
    const started = Date.now();
    let pathname = '';
    try {
      const url = new URL(request.url);
      pathname = url.pathname;
      const parsed = await this.#parseControlRequest(request, url);
      if (parsed instanceof Response) return parsed;
      if (!await this.#requireActiveCabinet()) return refusal(403, 'FORBIDDEN');
      const identity = await this.runtime.identity();
      if (!identity) return refusal(401, 'SIGN_IN_REQUIRED');
      this.#same(identity);
      return await this.#dispatch(pathname, identity, parsed);
    } catch (error) {
      // safe: control failures are logged and converted to bounded refusal responses
      const known = error instanceof PlatformControlFailure || error instanceof IdentityError;
      const status = known ? error.status : 503;
      const code = known ? error.code : 'PLATFORM_UNAVAILABLE';
      if (status >= 500 || !known) {
        logTelemetry('error', 'platform.control.error', { path: pathname, status, code, durationMs: Date.now() - started, error: safeErrorOf(error) });
      }
      return refusal(status, code);
    }
  }
}
