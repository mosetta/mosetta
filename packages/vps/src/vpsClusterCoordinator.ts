import { NatsClusterBus, NatsRateLimiter, NatsWsClient } from '@mosetta/cluster-nats';
import type { IClusterBus, INatsSubscription, INatsWebSocketLike } from '@mosetta/cluster-nats';
import type { IRateLimiter } from '@mosetta/host-platform/host';
import { invalidatePublicProjectRecord } from '@mosetta/host-platform/wiring';
import { invalidateServiceConnections, onServiceConnectionsMutated } from '@mosetta/services';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { CACHE_INVALIDATE_TOPIC, DirectClusterBus, SERVICES_INVALIDATE_TOPIC } from './directClusterBus';
import { InMemoryRateLimiter } from './rateLimiter';
import { optStr } from './vpsEnvConfig';
import type { IVpsEnv } from './vpsTypes';

export interface IVpsClusterCoordinatorOptions {
  readonly env: IVpsEnv;
  readonly registryDb: ISqlDatabase | null;
  readonly cacheScopeKey?: string;
  readonly rateLimiter?: IRateLimiter;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: (url: string) => INatsWebSocketLike;
  readonly now?: () => number;
}

interface IProjectInvalidateEvent {
  readonly subdomain: string;
}

interface IServiceConnectionsInvalidateEvent {
  readonly projectId: string;
}

/**
 * Coordinates optional multi-node VPS messaging over the private control listener or NATS:
 * distributed sliding-window rate limiting and instant cross-node public project cache invalidation.
 * Defaults to local in-memory behavior when neither transport is configured.
 */
export class VpsClusterCoordinator {
  readonly nodeId: string;

  readonly rateLimiter: IRateLimiter;

  private readonly client: NatsWsClient | null;

  private readonly bus: IClusterBus | null;

  private readonly direct?: DirectClusterBus;

  private readonly natsRateLimiter: NatsRateLimiter | null;

  private readonly cacheSub: INatsSubscription | null;

  private readonly servicesSub: INatsSubscription | null;

  private readonly stopServiceMutateListener: (() => void) | null;

  constructor(options: IVpsClusterCoordinatorOptions) {
    this.nodeId = optStr(options.env.VPS_NODE_ID) ?? `vps-${crypto.randomUUID().slice(0, 8)}`;
    const natsUrl = optStr(options.env.NATS_URL);
    const role = optStr(options.env.MOSETTA_CLUSTER_ROLE);
    if (!natsUrl && !role) {
      this.client = null;
      this.bus = null;
      this.natsRateLimiter = null;
      this.cacheSub = null;
      this.servicesSub = null;
      this.stopServiceMutateListener = null;
      this.rateLimiter = options.rateLimiter ?? new InMemoryRateLimiter({ now: options.now });
      return;
    }

    const scopeKey = options.cacheScopeKey ?? 'vps';
    if (role) {
      this.client = null;
      this.direct = new DirectClusterBus(this.nodeId, {
        env: options.env, fetch: options.fetchImpl ?? fetch.bind(globalThis), now: options.now ?? Date.now,
        invalidate: () => {
          invalidatePublicProjectRecord(options.registryDb, undefined, scopeKey);
          invalidateServiceConnections();
        },
      });
      this.bus = this.direct;
    } else {
      this.client = new NatsWsClient({
        url: natsUrl!,
        authToken: optStr(options.env.NATS_AUTH_TOKEN),
        name: this.nodeId,
        webSocketFactory: options.webSocketFactory,
      });
      this.bus = new NatsClusterBus({ client: this.client, nodeId: this.nodeId, now: options.now });
    }

    if (options.rateLimiter) {
      this.natsRateLimiter = null;
      this.rateLimiter = options.rateLimiter;
    } else {
      this.natsRateLimiter = new NatsRateLimiter({ bus: this.bus, now: options.now });
      this.rateLimiter = this.natsRateLimiter;
    }

    this.cacheSub = this.bus.subscribe<IProjectInvalidateEvent>(
      CACHE_INVALIDATE_TOPIC,
      (event) => {
        if (!event || typeof event.subdomain !== 'string' || !event.subdomain) return;
        invalidatePublicProjectRecord(options.registryDb, event.subdomain, scopeKey);
      },
      { excludeSelf: true },
    );
    this.servicesSub = this.bus.subscribe<IServiceConnectionsInvalidateEvent>(
      SERVICES_INVALIDATE_TOPIC,
      (event) => {
        if (!event || typeof event.projectId !== 'string' || !event.projectId) return;
        invalidateServiceConnections(event.projectId);
      },
      { excludeSelf: true },
    );
    this.stopServiceMutateListener = onServiceConnectionsMutated((projectId) => {
      if (!this.bus || !projectId) return;
      this.bus.publish<IServiceConnectionsInvalidateEvent>(SERVICES_INVALIDATE_TOPIC, { projectId });
    });

    // Begin the handshake only after all subscriptions have been registered.
    this.direct?.start();
    void this.client?.connect().catch(() => {
      // safe: background NATS connect retries automatically; runtime degrades to local state
    });
  }

  get directConfigured(): boolean {
    return Boolean(this.direct);
  }

  get directConnected(): boolean {
    return this.direct?.connected ?? false;
  }

  readonly clusterFetch = (request: Request): Promise<Response> => this.direct?.fetch(request) ?? Promise.resolve(new Response(null, { status: 404 }));

  get natsConfigured(): boolean {
    return this.client !== null;
  }

  get natsConnected(): boolean {
    return this.client?.isConnected ?? false;
  }

  readonly onPublicProjectInvalidated = (subdomain: string): void => {
    if (!this.bus || !subdomain) return;
    this.bus.publish<IProjectInvalidateEvent>(CACHE_INVALIDATE_TOPIC, { subdomain });
  };

  dispose(): void {
    this.stopServiceMutateListener?.();
    this.servicesSub?.unsubscribe();
    this.cacheSub?.unsubscribe();
    this.natsRateLimiter?.dispose();
    this.direct?.close();
    this.client?.close();
  }
}
