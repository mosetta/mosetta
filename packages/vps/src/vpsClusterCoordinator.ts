import { NatsClusterBus, NatsRateLimiter, NatsWsClient } from '@mosetta/cluster-nats';
import type { INatsSubscription, INatsWebSocketLike } from '@mosetta/cluster-nats';
import type { IRateLimiter } from '@mosetta/host-platform/host';
import { invalidatePublicProjectRecord } from '@mosetta/host-platform/wiring';
import { invalidateServiceConnections, onServiceConnectionsMutated } from '@mosetta/services';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { InMemoryRateLimiter } from './rateLimiter';
import { optStr } from './vpsEnvConfig';
import type { IVpsEnv } from './vpsTypes';

export interface IVpsClusterCoordinatorOptions {
  readonly env: IVpsEnv;
  readonly registryDb: ISqlDatabase | null;
  readonly cacheScopeKey?: string;
  readonly rateLimiter?: IRateLimiter;
  readonly webSocketFactory?: (url: string) => INatsWebSocketLike;
  readonly now?: () => number;
}

interface IProjectInvalidateEvent {
  readonly subdomain: string;
}

interface IServiceConnectionsInvalidateEvent {
  readonly projectId: string;
}

const CACHE_INVALIDATE_TOPIC = 'cache.project.invalidate';
const SERVICES_INVALIDATE_TOPIC = 'cache.services.invalidate';

/**
 * Coordinates optional multi-node VPS cluster messaging over NATS WebSockets:
 * distributed sliding-window rate limiting and instant cross-node public project cache invalidation.
 * Falls back transparently to local in-memory behavior when `NATS_URL` is unset.
 */
export class VpsClusterCoordinator {
  readonly nodeId: string;

  readonly rateLimiter: IRateLimiter;

  private readonly client: NatsWsClient | null;

  private readonly bus: NatsClusterBus | null;

  private readonly natsRateLimiter: NatsRateLimiter | null;

  private readonly cacheSub: INatsSubscription | null;

  private readonly servicesSub: INatsSubscription | null;

  private readonly stopServiceMutateListener: (() => void) | null;

  constructor(options: IVpsClusterCoordinatorOptions) {
    this.nodeId = optStr(options.env.VPS_NODE_ID) ?? `vps-${crypto.randomUUID().slice(0, 8)}`;
    const natsUrl = optStr(options.env.NATS_URL);
    if (!natsUrl) {
      this.client = null;
      this.bus = null;
      this.natsRateLimiter = null;
      this.cacheSub = null;
      this.servicesSub = null;
      this.stopServiceMutateListener = null;
      this.rateLimiter = options.rateLimiter ?? new InMemoryRateLimiter({ now: options.now });
      return;
    }

    this.client = new NatsWsClient({
      url: natsUrl,
      authToken: optStr(options.env.NATS_AUTH_TOKEN),
      name: this.nodeId,
      webSocketFactory: options.webSocketFactory,
    });
    this.bus = new NatsClusterBus({
      client: this.client,
      nodeId: this.nodeId,
      now: options.now,
    });

    if (options.rateLimiter) {
      this.natsRateLimiter = null;
      this.rateLimiter = options.rateLimiter;
    } else {
      this.natsRateLimiter = new NatsRateLimiter({ bus: this.bus, now: options.now });
      this.rateLimiter = this.natsRateLimiter;
    }

    const scopeKey = options.cacheScopeKey ?? 'vps';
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

    // Kick off non-blocking background handshake; failures auto-retry inside NatsWsClient.
    void this.client.connect().catch(() => {
      // safe: background NATS connect retries automatically; runtime degrades to local state
    });
  }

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
    this.client?.close();
  }
}
