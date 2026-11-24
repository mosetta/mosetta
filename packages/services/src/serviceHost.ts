import { identityConsumerOf } from '@mosetta/auth-service/consumer';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service/consumer';
import type { IRootSourceAdmission, IRootSourcePolicies, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import { callerOutboundRequest, hostCallbackDestinations } from '@mosetta/host-platform/host';
import type { IHostCallbackIdentity } from '@mosetta/host-platform/host';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest } from '@mosetta/identity';
import { AccessPolicy, ProjectAccess } from '@mosetta/server-action/access';
import { IDENTITY_HEADER, SITE_HEADER, encodeSite } from '@mosetta/server-action/core';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IExecutionTarget, IRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IProjectRecord, IProjectRegistry } from '@mosetta/tenancy';
import {
  INSTALLATIONS_PATH,
  SERVICES_PATH,
  actionOfPath,
  connectDefaults,
  forwardToService,
  handleInstallations,
  handleServices,
  serviceBlockOf,
} from './protocol';
import type { IInstallations, IServiceConnections, IServicesHost } from './protocol';
import { ConsumerServiceInvocation, PublisherServiceInvocation } from './serviceInvocation';
import type { IServiceInvocationPlan, IServiceInvocationPort, TServiceRun } from './serviceInvocation';

/** Server-private native entrypoint props. Only the delegated child crosses this boundary. */
export interface IServiceInvocationProps {
  readonly plan: IServiceInvocationPlan;
  readonly credential: string;
  readonly expiresAtMs: number;
  readonly clientAddress?: string;
  readonly callbackTarget?: IExecutionTarget;
  readonly content?: IRootSourceAdmission;
}

/** Built from the current entrypoint event's env. No binding or transport belongs to warm config. */
export interface IServiceHostRuntime {
  readonly sourcePolicies?: IRootSourcePolicies;
  readonly contentSourcePolicy?: Pick<IRootSourcePolicyPort, 'bind'>;
  readonly registry: Pick<IProjectRegistry, 'byId' | 'byNamespace' | 'palette'>;
  readonly apiOrigin: string | null;
  /** Resolve a canonical installation origin through the actual registry, never a body projectId. */
  project(origin: string): Promise<IProjectRecord | null>;
  origin(project: IProjectRecord): string;
  connections(consumer: IProjectRecord): IServiceConnections;
  installations(publisher: IProjectRecord): IInstallations;
  publisher(request: Request, publisher: IProjectRecord, admit: (request: Request, run: TServiceRun) => Promise<Response>): Promise<Response>;
  /** Fresh API binding or private platform reentry. The request already carries the same child. */
  forward(request: Request, content?: IRootSourceAdmission): Promise<Response>;
  resources?(publisher: IProjectRecord, target: IExecutionTarget): Promise<Pick<IRequestExecution, 'store' | 'secrets' | 'database'>>;
  /** Header name used to forward the host-supplied client IP address (default: `'cf-connecting-ip'`). */
  readonly clientIpHeader?: string;
}

interface IServiceDelegator {
  delegate(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
}

type TServiceEntry = (options: { props: IServiceInvocationProps }) => ICallerFetch;

function entry(ctx: IHostContext | undefined, name: 'ServiceInvocation' | 'ServiceCallback'): TServiceEntry | null {
  const value = ctx?.exports?.[name];
  return typeof value === 'function' ? value as TServiceEntry : null;
}

function checkProps(props: IServiceInvocationProps): void {
  if (!props || typeof props.credential !== 'string' || props.credential.length > 16_384
    || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(props.credential)
    || !Number.isSafeInteger(props.expiresAtMs) || props.expiresAtMs <= Date.now()
    || props.clientAddress !== undefined && (!props.clientAddress || props.clientAddress.length > 128 || /[\r\n]/.test(props.clientAddress))) throw new IdentityError('INVALID_PASS');
}

class ExternalServiceUnavailable extends Error {}

function failure(error: unknown): Response {
  if (error instanceof ExternalServiceUnavailable) return Response.json({ error: { code: 'PRIVATE_SERVICE_UNAVAILABLE',
    message: 'Human service calls require a trusted same-installation publisher.' } }, { status: 501, headers: { 'cache-control': 'no-store' } });
  const failed = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  return Response.json({ error: { code: failed.code, message: failed.message } }, { status: failed.status, headers: { 'cache-control': 'no-store' } });
}

/** Installed on a consumer event; Root delegate preserves the selected parent's current/frozen floor. */
export function serviceConsumerOf(identity: IServiceDelegator, ctx: IHostContext | undefined, origin: string, projectId: string,
  connections: IServiceConnections, clientAddress?: string): IServiceInvocationPort | null {
  const invocation = entry(ctx, 'ServiceInvocation');
  if (!invocation) return null;
  return new ConsumerServiceInvocation(origin, projectId, connections, { dispatch: async (request, plan) => {
    const child = await identity.delegate({ via: 'service:' + plan.installation, projects: [{ projectId }] });
    const props: IServiceInvocationProps = { plan, credential: child.accessToken, expiresAtMs: child.expiresAt * 1000,
      ...(clientAddress ? { clientAddress } : {}) };
    checkProps(props);
    return invocation({ props }).fetch(request);
  } });
}

/** Recreated on every private entrypoint fetch, including every later callback. */
export class ServiceHost {
  constructor(private readonly env: IIdentityConsumerEnv, private readonly ctx: IHostContext,
    private readonly props: IServiceInvocationProps, private readonly runtime: IServiceHostRuntime) {}

  private async selected(externalUnavailable = false) {
    checkProps(this.props);
    const { plan } = this.props;
    const [consumer, candidate] = await Promise.all([this.runtime.registry.byId(plan.consumerProjectId), this.runtime.project(plan.publisherOrigin)]);
    if (!consumer || consumer.status !== 'active' || consumer.ready !== true || this.runtime.origin(consumer) !== plan.consumerOrigin) throw new IdentityError('FORBIDDEN');
    if (!candidate && externalUnavailable) throw new ExternalServiceUnavailable();
    const publisher = candidate ? await this.runtime.registry.byId(candidate.id) : null;
    if (!publisher || publisher.status !== 'active' || publisher.ready !== true || this.runtime.origin(publisher) !== plan.publisherOrigin) throw new IdentityError('FORBIDDEN');
    return { consumer, publisher };
  }

  private async guard(externalUnavailable = false) {
    const { consumer, publisher } = await this.selected(externalUnavailable);
    const { plan } = this.props;
    const connection = () => this.runtime.connections(consumer).get(plan.brand);
    const caller = async () => {
      checkProps(this.props);
      // Only the credential selection is frozen. A new consumer/client and fresh current read are
      // obtained on every call; no retained profile/current Promise can outlive authority TTL.
      const request = new Request(plan.consumerOrigin, { headers: { authorization: 'Bearer ' + this.props.credential } });
      const result = await identityConsumerOf(this.env).caller(request, consumer.id, { fresh: true });
      if (!result) throw new IdentityError('INVALID_PASS');
      return result;
    };
    const code = async () => {
      if (!this.runtime.apiOrigin) return null;
      const [owner, palette] = await Promise.all([this.runtime.registry.byNamespace(consumer.namespace), this.runtime.registry.palette(consumer.namespace)]);
      if (owner?.id !== consumer.id || palette && palette.projectId !== consumer.id) throw new IdentityError('FORBIDDEN');
      return { api: this.runtime.apiOrigin, palette: consumer.namespace, projectId: consumer.id };
    };
    const guard = new PublisherServiceInvocation(plan, {
      installations: this.runtime.installations(publisher), connection, caller, code,
      contentAllowed: () => this.props.content !== undefined,
      callback: async (target) => {
        const callback = entry(this.ctx, 'ServiceCallback');
        if (!callback) throw new IdentityError('INVALID_CONFIG');
        const content = await this.runtime.contentSourcePolicy?.bind(target, 'content') ?? null;
        return callback({ props: { ...this.props, callbackTarget: target, ...(content ? { content } : {}) } });
      },
      ...(this.runtime.resources ? { resources: (target: IExecutionTarget) => this.runtime.resources!(publisher, target) } : {}),
    });
    return { guard, publisher, code };
  }

  async invocation(request: Request): Promise<Response> {
    const { guard, publisher } = await this.guard(true);
    return this.runtime.publisher(request, publisher, (selected, run) => guard.admit(selected, run));
  }

  async callback(request: Request): Promise<Response> {
    const { guard, code } = await this.guard();
    const destinations = hostCallbackDestinations(this.props.plan.consumerOrigin, await code(), this.props.content !== undefined);
    return guard.callback(request, { fetch: async (clean) => {
      checkProps(this.props);
      const routed = callerOutboundRequest(clean, { credential: this.props.credential, expiresAtMs: this.props.expiresAtMs,
        destinations, ...(this.props.clientAddress ? { clientAddress: this.props.clientAddress } : {}) }, Date.now(), this.runtime.clientIpHeader);
      if (routed instanceof Response) return routed;
      return this.runtime.forward(routed, this.props.content);
    } });
  }
}

/** A concrete WorkerEntrypoint exposes fetch only; runtime readers stay in this event's closure. */
export async function serviceInvocationFetch(request: Request, env: IIdentityConsumerEnv, ctx: IHostContext,
  props: IServiceInvocationProps, runtime: IServiceHostRuntime): Promise<Response> {
  try {
    return await new ServiceHost(env, ctx, props, runtime).invocation(request);
  } catch (error) {
    return failure(error);
  }
}

export async function serviceCallbackFetch(request: Request, env: IIdentityConsumerEnv, ctx: IHostContext,
  props: IServiceInvocationProps, runtime: IServiceHostRuntime): Promise<Response> {
  try {
    return await new ServiceHost(env, ctx, props, runtime).callback(request);
  } catch (error) {
    return failure(error);
  }
}

/** Only handleInstallations' verified technical handshake may call this closure, never public HTTP claims. */
export function serviceInstallRun(run: TServiceRun, publisherOrigin: string, publisherId: string,
  resources?: (target: IExecutionTarget) => Promise<Pick<IRequestExecution, 'store' | 'secrets' | 'database'>>): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const action = actionOfPath(url.pathname);
    if (url.origin !== publisherOrigin || !action || action.tile !== 'service' || action.action !== 'install' || request.method !== 'POST') throw new IdentityError('FORBIDDEN');
    const body: unknown = await request.clone().json();
    const consumer = body && typeof body === 'object' && 'consumer' in body ? body.consumer : null;
    if (typeof consumer !== 'string' || new URL(consumer).origin !== consumer || consumer === publisherOrigin) throw new IdentityError('FORBIDDEN');
    return run(request, async (selected, target) => {
      if (target.moduleId !== action.fullId || target.endpoint) throw new IdentityError('FORBIDDEN');
      const headers = new Headers(selected.headers);
      for (const name of ['authorization', 'cookie', IDENTITY_HEADER, SITE_HEADER]) headers.delete(name);
      headers.set(IDENTITY_HEADER, JSON.stringify({ via: 'service-install', site: consumer }));
      headers.set(SITE_HEADER, encodeSite({ origin: consumer }));
      return { ...(resources ? await resources(target) : {}),
        request: ProjectAccess.withContext(new Request(selected, { headers }), { projectId: publisherId, scopeIds: [] }), callerOutbound: null };
    });
  };
}

/** The host's one serviceCall attachment: public technical management or bounded private human handoff. */
export function serviceCallFor(identity: IHostCallbackIdentity, ctx: IHostContext | undefined,
  config: {
    readonly projectId: string;
    readonly origin: string;
    readonly services: IServicesHost;
    readonly clientIp?: (request: Request) => string | undefined;
  }): (
  request: Request,
  run: TServiceRun,
  options?: { readonly defaultsBootstrap?: boolean },
) => Promise<Response | null> {
  return async (request, run, options) => {
    const { services, projectId, origin } = config;
    const url = new URL(request.url);
    if (url.origin !== origin) throw new IdentityError('FORBIDDEN');
    const host = { ...services, runAction: serviceInstallRun(run, origin, projectId) };
    if (url.pathname === INSTALLATIONS_PATH || url.pathname.startsWith(INSTALLATIONS_PATH + '/')) return handleInstallations(request, host);
    if (url.pathname === SERVICES_PATH) {
      const readCaller = () => (options?.defaultsBootstrap && request.method === 'GET' && identity.caller
        ? identity.caller()
        : identity.callbackCaller());
      let caller = await readCaller();
      if (!caller) throw new IdentityError('INVALID_PASS');
      if (caller.current.projectId !== projectId || !caller.current.may.length) throw new IdentityError('FORBIDDEN');
      const session = { sub: caller.person.id, via: caller.person.via, login: caller.person.login,
        iat: caller.proof.issuedAt, exp: caller.proof.expiresAt };
      // Public discovery remains identity-free. The workbench's authenticated services GET is
      // where platform-configured defaults join the site, preserving explicit declined choices.
      if (request.method === 'GET' && services.defaults?.length) {
        await connectDefaults(url, session, services.defaults, host);
        if (!caller.current.cacheable || caller.current.expiresAtMs <= Date.now()) {
          caller = await readCaller();
          if (!caller) throw new IdentityError('INVALID_PASS');
          if (caller.current.projectId !== projectId || !caller.current.may.length) throw new IdentityError('FORBIDDEN');
        }
      }
      if (caller.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
      if (caller.current.cacheable && caller.current.expiresAtMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const mayChange = new AccessPolicy(projectId, caller.current.scopeIds).can(caller.current, 'services.manage', '*');
      if (request.method === 'GET' || !mayChange) return handleServices(request, host, session, mayChange);
      const mutation = await services.management?.human(request);
      if (!mutation) throw new IdentityError('INVALID_CONFIG');
      const response = await handleServices(request, { ...mutation.host, runAction: host.runAction }, session, true);
      if (response.ok) await mutation.finish();
      else await mutation.finish().catch(() => undefined);
      return response;
    }
    const action = actionOfPath(url.pathname);
    const connection = action ? await services.connections?.get(action.brand) : null;
    if (!connection) return null;
    const ip = config.clientIp ? config.clientIp(request) : (request.headers.get('cf-connecting-ip') ?? undefined);
    const invocation = serviceConsumerOf(identity, ctx, origin, projectId, services.connections!, ip);
    if (!invocation) return forwardToService(request, connection, { ...host, invocation });
    const caller = await identity.callbackCaller();
    if (!caller) throw new IdentityError('INVALID_PASS');
    if (caller.current.projectId !== projectId || !caller.current.may.length) throw new IdentityError('FORBIDDEN');
    const block = await serviceBlockOf(request, run);
    return forwardToService(request, connection, { ...host, invocation }, block);
  };
}
