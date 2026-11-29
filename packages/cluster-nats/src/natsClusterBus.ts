import type { INatsSubscription, NatsWsClient } from './natsWsClient';

export interface IClusterBusEnvelope<TPayload> {
  readonly nodeId: string;
  readonly ts: number;
  readonly payload: TPayload;
}

export interface IClusterBusOptions {
  readonly client: NatsWsClient;
  readonly nodeId?: string;
  readonly subjectPrefix?: string;
  readonly now?: () => number;
}

export interface IClusterSubscribeOptions {
  /** When `true` (default), ignores messages originally published by this same node. */
  readonly excludeSelf?: boolean;
}

export interface IClusterBus {
  readonly nodeId: string;
  publish<TPayload>(topic: string, payload: TPayload): boolean;
  subscribe<TPayload>(
    topic: string,
    handler: (payload: TPayload, meta: { readonly nodeId: string; readonly ts: number }) => void | Promise<void>,
    options?: IClusterSubscribeOptions,
  ): INatsSubscription;
}

const DECODER = new TextDecoder();

/**
 * Typed JSON cluster event bus over `NatsWsClient` with automatic node origin tagging and self-filtering.
 * Used for instant cross-node cache invalidation and real-time cluster broadcasts.
 */
export class NatsClusterBus implements IClusterBus {
  readonly nodeId: string;

  private readonly client: NatsWsClient;

  private readonly prefix: string;

  private readonly now: () => number;

  constructor(options: IClusterBusOptions) {
    this.client = options.client;
    this.nodeId = options.nodeId?.trim() || crypto.randomUUID();
    this.prefix = (options.subjectPrefix?.trim() || 'mosetta.cluster').replace(/\.+$/, '');
    this.now = options.now ?? Date.now;
  }

  subjectFor(topic: string): string {
    const clean = topic.replace(/^\.+|\.+$/g, '');
    return `${this.prefix}.${clean}`;
  }

  publish<TPayload>(topic: string, payload: TPayload): boolean {
    const envelope: IClusterBusEnvelope<TPayload> = {
      nodeId: this.nodeId,
      ts: this.now(),
      payload,
    };
    return this.client.publish(this.subjectFor(topic), JSON.stringify(envelope));
  }

  subscribe<TPayload>(
    topic: string,
    handler: (payload: TPayload, meta: { readonly nodeId: string; readonly ts: number }) => void | Promise<void>,
    options?: IClusterSubscribeOptions,
  ): INatsSubscription {
    const excludeSelf = options?.excludeSelf ?? true;
    return this.client.subscribe(this.subjectFor(topic), (msg) => {
      let parsed: IClusterBusEnvelope<TPayload>;
      try {
        parsed = JSON.parse(DECODER.decode(msg.payload)) as IClusterBusEnvelope<TPayload>;
      } catch {
        // safe: ignore malformed peer cluster broadcast payloads
        return;
      }
      if (!parsed || typeof parsed.nodeId !== 'string') return;
      if (excludeSelf && parsed.nodeId === this.nodeId) return;
      return handler(parsed.payload, { nodeId: parsed.nodeId, ts: parsed.ts });
    });
  }
}
