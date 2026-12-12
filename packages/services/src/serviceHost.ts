import { identityConsumerOf } from '@mosetta/auth-service/consumer';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service/consumer';
import { AppError } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import type { IRootSourceAdmission, IRootSourcePolicies, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import { callerOutboundRequest, hostCallbackDestinations, TELEMETRY_SERVICE_GRANT } from '@mosetta/host-platform/host';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import type { ISiteCode } from '@mosetta/server-action/core';
import type { IExecutionTarget, IRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IProjectRecord, IProjectRegistry } from '@mosetta/tenancy';
import { ExternalServiceUnavailableError } from './errors';
import type { IInstallations, IServiceConnections } from './protocol';
import { checkServiceInvocationProps, serviceHostEntry } from './serviceHostCall';
import { PublisherServiceInvocation } from './serviceInvocation';
import type { IServiceInvocationPlan, TServiceRun } from './serviceInvocation';

export {
  checkServiceInvocationProps,
  serviceCallFor,
  serviceConsumerOf,
  serviceInstallRun,
} from './serviceHostCall';
export type {
  IServiceCallConfig,
  IServiceCallOptions,
  IServiceConsumerOptions,
  IServiceDelegator,
  IServiceInstallRunOptions,
} from './serviceHostCall';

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

interface ISelectedProjects {
  readonly consumer: IProjectRecord;
  readonly publisher: IProjectRecord;
}

interface IServiceGuardBundle {
  readonly guard: PublisherServiceInvocation;
  readonly publisher: IProjectRecord;
  readonly code: () => Promise<(ISiteCode & { readonly projectId: string }) | null>;
}

function failure(error: unknown): Response {
  const headers = { 'cache-control': 'no-store' };
  if (error instanceof IdentityError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      { status: error.status, headers },
    );
  }
  const { payload, isAppError } = ErrorGate.normalize(error);
  if (isAppError && AppError.isAnyAppError(error) && error.exposure === 'public') {
    return Response.json(
      { error: { code: payload.code, message: payload.message } },
      { status: payload.status, headers },
    );
  }
  const fallback = new IdentityError('IDENTITY_UNAVAILABLE');
  return Response.json(
    { error: { code: fallback.code, message: fallback.message } },
    { status: fallback.status, headers },
  );
}

function isActiveProjectAt(
  project: IProjectRecord | null,
  expectedOrigin: string,
  runtime: IServiceHostRuntime,
): project is IProjectRecord {
  return Boolean(
    project
    && project.status === 'active'
    && project.ready === true
    && runtime.origin(project) === expectedOrigin,
  );
}

/** Per-event context for `ServiceHost`, `serviceInvocationFetch`, and `serviceCallbackFetch`. */
export interface IServiceHostContext {
  readonly env: IIdentityConsumerEnv;
  readonly ctx: IHostContext;
  readonly props: IServiceInvocationProps;
  readonly runtime: IServiceHostRuntime;
}

/** Recreated on every private entrypoint fetch, including every later callback. */
export class ServiceHost {
  private readonly env: IIdentityConsumerEnv;

  private readonly ctx: IHostContext;

  private readonly props: IServiceInvocationProps;

  private readonly runtime: IServiceHostRuntime;

  constructor(context: IServiceHostContext) {
    this.env = context.env;
    this.ctx = context.ctx;
    this.props = context.props;
    this.runtime = context.runtime;
  }

  private async selected(externalUnavailable = false): Promise<ISelectedProjects> {
    checkServiceInvocationProps(this.props);
    const { plan } = this.props;
    const [consumer, candidate] = await Promise.all([
      this.runtime.registry.byId(plan.consumerProjectId),
      this.runtime.project(plan.publisherOrigin),
    ]);
    if (!isActiveProjectAt(consumer, plan.consumerOrigin, this.runtime)) {
      throw new IdentityError('FORBIDDEN');
    }
    if (!candidate && externalUnavailable) {
      throw new ExternalServiceUnavailableError();
    }
    const publisher = candidate ? await this.runtime.registry.byId(candidate.id) : null;
    if (!isActiveProjectAt(publisher, plan.publisherOrigin, this.runtime)) {
      throw new IdentityError('FORBIDDEN');
    }
    return { consumer, publisher };
  }

  private async guard(externalUnavailable = false): Promise<IServiceGuardBundle> {
    const { consumer, publisher } = await this.selected(externalUnavailable);
    const { plan } = this.props;
    const caller = async (): Promise<IIdentityRequestCaller> => {
      checkServiceInvocationProps(this.props);
      const request = new Request(plan.consumerOrigin, { headers: { authorization: 'Bearer ' + this.props.credential } });
      const result = await identityConsumerOf(this.env).caller(request, consumer.id, { fresh: true });
      if (!result) throw new IdentityError('INVALID_PASS');
      return result;
    };
    const code = async (): Promise<(ISiteCode & { readonly projectId: string }) | null> => {
      if (!this.runtime.apiOrigin) return null;
      const [owner, palette] = await Promise.all([
        this.runtime.registry.byNamespace(consumer.namespace),
        this.runtime.registry.palette(consumer.namespace),
      ]);
      if (owner?.id !== consumer.id || (palette && palette.projectId !== consumer.id)) {
        throw new IdentityError('FORBIDDEN');
      }
      return { api: this.runtime.apiOrigin, palette: consumer.namespace, projectId: consumer.id };
    };
    const guard = new PublisherServiceInvocation(plan, {
      installations: this.runtime.installations(publisher),
      connection: () => this.runtime.connections(consumer).get(plan.brand),
      caller,
      code,
      contentAllowed: () => this.props.content !== undefined,
      callback: async (target) => {
        const callback = serviceHostEntry(this.ctx, 'ServiceCallback');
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
    const { plan, content } = this.props;
    const destinations = hostCallbackDestinations(plan.consumerOrigin, await code(), {
      content: content !== undefined, telemetry: plan.grant.includes(TELEMETRY_SERVICE_GRANT),
    });
    return guard.callback(request, {
      fetch: async (clean) => {
        checkServiceInvocationProps(this.props);
        const routed = callerOutboundRequest(
          clean,
          {
            credential: this.props.credential,
            expiresAtMs: this.props.expiresAtMs,
            destinations,
            ...(this.props.clientAddress ? { clientAddress: this.props.clientAddress } : {}),
          },
          Date.now(),
          this.runtime.clientIpHeader,
        );
        if (routed instanceof Response) return routed;
        return this.runtime.forward(routed, this.props.content);
      },
    });
  }
}

/** A concrete WorkerEntrypoint exposes fetch only; runtime readers stay in this event's closure. */
export async function serviceInvocationFetch(
  request: Request,
  context: IServiceHostContext,
): Promise<Response> {
  const outcome = await ErrorGate.run(() => new ServiceHost(context).invocation(request));
  return outcome.ok ? outcome.value : failure(outcome.cause);
}

export async function serviceCallbackFetch(
  request: Request,
  context: IServiceHostContext,
): Promise<Response> {
  const outcome = await ErrorGate.run(() => new ServiceHost(context).callback(request));
  return outcome.ok ? outcome.value : failure(outcome.cause);
}
