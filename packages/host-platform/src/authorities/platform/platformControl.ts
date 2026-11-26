import { AccessPolicy } from '@mosetta/identity/authorization';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityPersonAccess, IIdentityRequestCaller } from '@mosetta/identity';
import { PLATFORM_CONTROL_ORIGIN } from '@mosetta/server-action/server';
import type { IPlatformSite, IPlatformMoveIn, IPlatformSiteIcon, IPlatformStartSchemas, TPlatformStartCommand } from '@mosetta/server-action/server';
import type { IProjectRecord } from '@mosetta/tenancy';
import { accountOf } from '../../platform/provisioning';
import type { IProvisioning } from '../../platform/provisioning';
import { logTelemetry, safeErrorOf } from '../../platform/telemetry';
import type { PlatformGithub } from './platformGithub';

/** Narrow start-flow executor port so ./authorities remains free of AI SDK dependencies. */
export interface IPlatformStartPort {
  execute(command: TPlatformStartCommand, input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

/** Fresh Root readers bound to one actual selected credential by the private invocation binder. */
export class PlatformControlFailure extends Error {
  constructor(readonly code: string, readonly status = 409) {
    super('The platform operation could not be completed.');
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
  moveIn?(identity: IIdentityPersonAccess, requestId: string, subdomain: string, onboarding: Readonly<Record<string, unknown>>): Promise<IPlatformMoveIn>;
  /** Root-only session/quota/credential-fenced creation. Absent until that physical port is ready. */
  create?(identity: IIdentityPersonAccess, requestId: string, subdomain: string): Promise<IPlatformSite>;
  /** Root-only physical lifecycle. No fallback to legacy unbounded external deletion. */
  remove?(identity: IIdentityPersonAccess, project: IProjectRecord, confirm: string): Promise<void>;
}

const reply = (status: number, value: unknown): Response => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const refusal = (status: number, code: string): Response => reply(status, { error: { code } });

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
      || access.current.audience !== identity.proof.audience || access.current.grantId !== identity.proof.grantId) throw new IdentityError('INVALID_PASS');
    return access;
  }

  async fetch(request: Request): Promise<Response> {
    const started = Date.now();
    let pathname = '';
    try {
      const url = new URL(request.url);
      pathname = url.pathname;
      const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
      const starts = ['scout', 'look', 'transcribe', 'nextQuestion', 'understand', 'plan'] as const;
      const routes = ['/account', '/create', '/remove', '/move-in', '/site-icon', '/github/status', '/github/repositories', '/github/go', '/github/done',
        ...starts.map((name) => '/start/' + name)];
      if (url.origin !== PLATFORM_CONTROL_ORIGIN || !routes.includes(url.pathname) || url.search || url.hash) return refusal(404, 'NO_SUCH_OPERATION');
      if (request.method !== 'POST') return refusal(405, 'METHOD_NOT_ALLOWED');
      if (request.headers.has('authorization') || request.headers.has('cookie')) return refusal(400, 'INVALID_REQUEST');
      const value: unknown = await request.json();
      if (!value || typeof value !== 'object' || Array.isArray(value)) return refusal(400, 'INVALID_REQUEST');
      const input = value as Record<string, unknown>;
      const { runtime } = this;
      if (!runtime.cabinetProjectId || runtime.hostProjectId !== runtime.cabinetProjectId) return refusal(403, 'FORBIDDEN');
      const cabinet = await runtime.provisioning.registry.byId(runtime.cabinetProjectId);
      if (!cabinet || cabinet.id !== runtime.cabinetProjectId || cabinet.status !== 'active' || cabinet.ready !== true) return refusal(403, 'FORBIDDEN');
      const identity = await runtime.identity();
      if (!identity) return refusal(401, 'SIGN_IN_REQUIRED');
      this.#same(identity);
      if (url.pathname === '/account') {
        if (Object.keys(input).length) return refusal(400, 'INVALID_REQUEST');
        // Listing candidates is private; no out-of-ceiling icon/store read or row leaves this port.
        const quotaAllowed = identity.proof.kind === 'session' || Boolean(await runtime.canCreateSite?.());
        const quota = quotaAllowed && runtime.interactiveQuota ? await runtime.interactiveQuota() : undefined;
        const account = await accountOf(runtime.provisioning, identity.person, async (target) => {
          const access = await this.#availableProject(identity, target);
          return access?.current.may.length ? access.current.may : null;
        }, quota);
        this.#same(await runtime.identity() ?? (() => {
          throw new IdentityError('INVALID_PASS');
        })());
        return reply(200, account);
      }
      if (url.pathname === '/site-icon') {
        if (!runtime.siteIcon) return refusal(503, 'PLATFORM_UNAVAILABLE');
        const { projectId, ...ask } = input;
        if (typeof projectId !== 'string' || !projectId || projectId.length > 512) return refusal(400, 'INVALID_REQUEST');
        return reply(200, await runtime.siteIcon(projectId, ask));
      }
      if (url.pathname.startsWith('/github/')) {
        if (identity.proof.kind !== 'session') return refusal(403, 'FORBIDDEN');
        if (!runtime.github) return refusal(503, 'PLATFORM_UNAVAILABLE');
        const step = url.pathname.slice('/github/'.length);
        if (step === 'status' || step === 'repositories') {
          if (Object.keys(input).length) return refusal(400, 'INVALID_REQUEST');
          return reply(200, step === 'status' ? await runtime.github.status() : await runtime.github.repositories());
        }
        const nullable = (value: unknown, max: number): value is string | null => value === null || typeof value === 'string' && value.length <= max;
        if (step === 'go') {
          if (Object.keys(input).length !== 3 || !['connect', 'add', 'setup'].includes(String(input.step))
            || !nullable(input.back, 2048) || !nullable(input.state, 4096)) return refusal(400, 'INVALID_REQUEST');
          return reply(200, await runtime.github.go({ step: input.step as 'connect' | 'add' | 'setup', back: input.back, state: input.state }));
        }
        if (Object.keys(input).length !== 3 || !nullable(input.code, 512) || !nullable(input.state, 4096)
          || !nullable(input.setupAction, 64)) return refusal(400, 'INVALID_REQUEST');
        return reply(200, await runtime.github.done({ code: input.code, state: input.state, setupAction: input.setupAction }));
      }
      if (url.pathname.startsWith('/start/')) {
        if (identity.proof.kind !== 'session') return refusal(403, 'FORBIDDEN');
        if (!runtime.start || !runtime.startSchemas) return refusal(503, 'PLATFORM_UNAVAILABLE');
        const command = url.pathname.slice('/start/'.length) as TPlatformStartCommand;
        if (!runtime.startSchemas[command].safeParse(input).success) return refusal(400, 'INVALID_REQUEST');
        return reply(200, await runtime.start.execute(command, input));
      }
      if (url.pathname === '/move-in') {
        if (identity.proof.kind !== 'session') return refusal(403, 'FORBIDDEN');
        if (Object.keys(input).length !== 3 || !uuid(input.requestId) || typeof input.subdomain !== 'string' || input.subdomain.length > 64
          || !input.onboarding || typeof input.onboarding !== 'object' || Array.isArray(input.onboarding)) return refusal(400, 'INVALID_REQUEST');
        if (!runtime.moveIn) return refusal(503, 'PLATFORM_UNAVAILABLE');
        return reply(200, await runtime.moveIn(identity, input.requestId, input.subdomain, input.onboarding as Record<string, unknown>));
      }
      if (url.pathname === '/create') {
        if (Object.keys(input).length !== 2 || !uuid(input.requestId) || typeof input.subdomain !== 'string' || input.subdomain.length > 64) return refusal(400, 'INVALID_REQUEST');
        if (identity.proof.kind !== 'session' && !(await runtime.canCreateSite?.())) return refusal(403, 'FORBIDDEN');
        if (!runtime.create) return refusal(501, 'PLATFORM_UNAVAILABLE');
        return reply(200, await runtime.create(identity, input.requestId, input.subdomain));
      }
      if (Object.keys(input).length !== 2 || typeof input.id !== 'string' || typeof input.confirm !== 'string' || input.id.length > 512 || input.confirm.length > 64) return refusal(400, 'INVALID_REQUEST');
      const target = await runtime.provisioning.registry.byId(input.id);
      if (!target || !['active', 'deleting'].includes(target.status)) return refusal(404, 'NO_SUCH_PROJECT');
      if (target.status === 'active' && !runtime.remove) {
        const access = await this.#availableProject(identity, target);
        if (!access) throw new IdentityError('FORBIDDEN');
        if (!new AccessPolicy(target.id, access.current.scopeIds).can(access.current, 'site.remove', '*')) return refusal(403, 'FORBIDDEN');
      }
      if (!runtime.remove) return refusal(501, 'PLATFORM_UNAVAILABLE');
      await runtime.remove(identity, target, input.confirm);
      return reply(200, {});
    } catch (error) {
      const status = error instanceof PlatformControlFailure || error instanceof IdentityError ? error.status : 503;
      const code = error instanceof PlatformControlFailure || error instanceof IdentityError ? error.code : 'PLATFORM_UNAVAILABLE';
      if (status >= 500 || !(error instanceof PlatformControlFailure || error instanceof IdentityError)) {
        logTelemetry('error', 'platform.control.error', { path: pathname, status, code, durationMs: Date.now() - started, error: safeErrorOf(error) });
      }
      return refusal(status, code);
    }
  }
}
