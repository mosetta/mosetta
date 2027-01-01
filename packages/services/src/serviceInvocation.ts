// Architectural invariants for consumer-to-publisher service invocation:
// - Service palette calls ALWAYS proxy through the consumer host (browser never calls publisher
//   directly -> no CORS required, and the connection key never leaves the consumer host).
// - Outgoing requests strip `authorization`, `cookie`, and all reserved internal headers via
//   `stripServiceRequestHeaders()`; the consumer host mints a short-lived human delegation on the
//   private dispatch transport instead of forwarding raw credentials.
// - Action handler code remains identical across local code mode and remote service mode.
import { IdentityError } from '@mosetta/identity';
import { ProjectAllowances, PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import {
  BLOCK_GIVEN_HEADER,
  BLOCK_HEADER,
  BLOCK_ORIGIN_HEADER,
  DRAFT_ACCESS_HEADER,
  ENDPOINT_HEADER,
  IDENTITY_HEADER,
  PUBLISH_TARGET_HEADER,
  SERVICE_CALL_HEADER,
  SITE_HEADER,
  fullServerTileId,
} from '@mosetta/server-action/core';
import type { ICallerFetch, ISiteCode } from '@mosetta/server-action/core';
import type { IExecutionTarget, IRequestExecution, TRequestExecution } from '@mosetta/server/factoryGate';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import { ServiceProtocolCodec } from './protocol';
import type { IInstallations, IServiceConnection, IServiceConnections } from './protocol';

export { PublisherServiceInvocation } from './publisherServiceInvocation';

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

const STRIPPED_HEADERS = [
  IDENTITY_HEADER,
  PROJECT_ACCESS_HEADER,
  SITE_HEADER,
  SERVICE_CALL_HEADER,
  BLOCK_GIVEN_HEADER,
  BLOCK_HEADER,
  BLOCK_ORIGIN_HEADER,
  DRAFT_ACCESS_HEADER,
  ENDPOINT_HEADER,
  PUBLISH_TARGET_HEADER,
  'x-mosetta-vouched',
  'x-mosetta-service-person',
  'x-mosetta-service-site',
  'x-mosetta-service-code',
  'x-mosetta-service-block',
  'x-mosetta-capabilities',
  'x-mosetta-capabilities-mode',
];

/** Validates an origin string strictly (scheme + host + optional port, no credentials). */
export function assertValidServiceOrigin(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.origin === raw && !url.username && !url.password && ['https:', 'http:'].includes(url.protocol)) {
      return raw;
    }
  } catch {
    // fallback: malformed origin string fails closed via IdentityError below
  }
  throw new IdentityError('INVALID_CONFIG');
}

/** Strips reserved internal and credential headers before forwarding across a service boundary. */
export function stripServiceRequestHeaders(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of [...STRIPPED_HEADERS, 'authorization', 'cookie']) {
    headers.delete(name);
  }
  return new Request(request, { headers, redirect: 'manual' });
}

/** Configuration for `ConsumerServiceInvocation`. */
export interface IConsumerServiceInvocationOptions {
  readonly consumerOrigin: string;
  readonly consumerProjectId: string;
  readonly connections: IServiceConnections;
  readonly transport: IServiceDispatchTransport;
}

/** Consumer-side connection selection is reread; no MSI key or human header enters the outgoing request. */
export class ConsumerServiceInvocation implements IServiceInvocationPort {
  private readonly consumerOrigin: string;

  private readonly consumerProjectId: string;

  private readonly connections: IServiceConnections;

  private readonly transport: IServiceDispatchTransport;

  constructor(options: IConsumerServiceInvocationOptions) {
    assertValidServiceOrigin(options.consumerOrigin);
    if (!ProjectAllowances.isId(options.consumerProjectId)) throw new IdentityError('INVALID_CONFIG');
    this.consumerOrigin = options.consumerOrigin;
    this.consumerProjectId = options.consumerProjectId;
    this.connections = options.connections;
    this.transport = options.transport;
  }

  async invoke(request: Request, selected: IServiceSelection): Promise<Response> {
    const current = await this.connections.get(selected.brand);
    const url = new URL(request.url);
    const action = ServiceProtocolCodec.actionOfPath(url.pathname);
    if (
      !current
      || current.brand !== selected.brand
      || current.installation !== selected.installation
      || current.publisher !== selected.publisher
      || !action
      || action.brand !== current.brand
      || action.fullId !== fullServerTileId({ namespace: current.brand, name: action.tile, version: current.version })
      || url.origin !== this.consumerOrigin
    ) {
      throw new IdentityError('FORBIDDEN');
    }
    assertValidServiceOrigin(current.publisher);
    const target = new Request(
      new URL(url.pathname + url.search, current.publisher),
      stripServiceRequestHeaders(request),
    );
    return this.transport.dispatch(target, {
      consumerOrigin: this.consumerOrigin,
      consumerProjectId: this.consumerProjectId,
      publisherOrigin: current.publisher,
      brand: current.brand,
      version: current.version,
      installation: current.installation,
      grant: [...current.grant],
      block: selected.block,
    });
  }
}
