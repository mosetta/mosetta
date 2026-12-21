import { timingSafeEqual } from 'node:crypto';
import type { IClusterBus, INatsSubscription } from '@mosetta/cluster-nats';
import { BATCH_SIZE, CLUSTER_PATH, DirectClusterClient, EVENT_LIMIT, HEARTBEAT_MS, NODE_HEADER, readChunks, SESSION_HEADER } from './directClusterClient';
import { VpsConfigError } from './errors';
import type { IVpsEnv } from './vpsTypes';

interface IEvent {
  readonly nodeId: string;
  readonly topic: string;
  readonly ts: number;
  readonly payload: unknown;
}

interface IDirectClusterOptions {
  readonly env: IVpsEnv;
  readonly invalidate: () => void;
  readonly now: () => number;
  readonly fetch: typeof fetch;
}

interface IPeer {
  readonly id: string;
  send(bytes: Uint8Array): void;
  close(): void;
}

const NODE_ID = /^[a-zA-Z0-9._-]{1,128}$/;
const encoder = new TextEncoder();
const reset = 'reset';
export const CACHE_INVALIDATE_TOPIC = 'cache.project.invalidate';
export const SERVICES_INVALIDATE_TOPIC = 'cache.services.invalidate';
// A peer using a custom limiter may relay a hit without subscribing to it locally.
const topics = new Set([CACHE_INVALIDATE_TOPIC, SERVICES_INVALIDATE_TOPIC, 'ratelimit.hit']);
const batchLimit = (EVENT_LIMIT + 1) * BATCH_SIZE;

async function readBatch(request: Request): Promise<string[]> {
  const size = Number(request.headers.get('content-length'));
  if (!request.body || size > batchLimit) return [];
  let length = 0;
  let frames = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of readChunks(request.body)) {
    length += chunk.byteLength;
    if (length > batchLimit) return [];
    frames += decoder.decode(chunk, { stream: true });
  }
  const lines = (frames + decoder.decode()).split('\n');
  return lines.length <= BATCH_SIZE ? lines : [];
}

/** Private, best-effort event bus for a compact cluster. Never route it on the public server. */
export class DirectClusterBus implements IClusterBus {
  private readonly peers = new Map<string, IPeer>();

  private readonly subscriptions = new Map<string, Set<(event: IEvent) => void>>();

  private readonly client?: DirectClusterClient;

  private readonly authorization: Uint8Array;

  private closed = false;

  constructor(readonly nodeId: string, private readonly options: IDirectClusterOptions) {
    const { env, invalidate } = options;
    const role = env.MOSETTA_CLUSTER_ROLE;
    const token = env.MOSETTA_CLUSTER_TOKEN;
    if (!NODE_ID.test(nodeId) || !token || !/^[!-~]{32,512}$/.test(token)) {
      throw new VpsConfigError('Direct clustering requires a valid node ID and a private token of at least 32 characters');
    }
    const authorization = 'Bearer ' + token;
    this.authorization = encoder.encode(authorization);
    if (role === 'worker') {
      this.client = new DirectClusterClient({
        nodeId, authorization, url: env.MOSETTA_CLUSTER_URL ?? '', fetch: options.fetch,
        onConnect: invalidate,
        onFrame: frame => {
          if (frame === reset) invalidate();
          else this.dispatch(this.decode(frame));
        },
      });
    } else if (role !== 'primary') {
      throw new VpsConfigError('MOSETTA_CLUSTER_ROLE must be primary or worker');
    }
  }

  start(): void {
    this.client?.start();
  }

  close(): void {
    this.closed = true;
    this.client?.close();
    for (const peer of this.peers.values()) peer.close();
    this.subscriptions.clear();
  }

  get connected(): boolean {
    return this.client?.connected ?? this.peers.size > 0;
  }

  subscribe<T>(
    topic: string, handler: (payload: T, meta: { nodeId: string; ts: number }) => void | Promise<void>,
  ): INatsSubscription {
    const listeners = this.subscriptions.get(topic) ?? new Set<(event: IEvent) => void>();
    const deliver = (event: IEvent) => {
      const pending = handler(event.payload as T, { nodeId: event.nodeId, ts: event.ts });
      if (pending) void pending.catch(() => this.options.invalidate());
    };
    listeners.add(deliver);
    this.subscriptions.set(topic, listeners);
    return {
      sid: crypto.randomUUID(), subject: topic,
      unsubscribe: () => {
        listeners.delete(deliver);
      },
    };
  }

  publish<T>(topic: string, payload: T): boolean {
    if (!this.connected || !topics.has(topic)) return false;
    const frame = JSON.stringify({ nodeId: this.nodeId, topic, ts: this.options.now(), payload });
    if (Buffer.byteLength(frame) > EVENT_LIMIT) return false;
    if (this.client) return this.client.send(frame);
    this.broadcast(frame);
    return true;
  }

  private broadcast(frame: string, source?: string): void {
    const bytes = encoder.encode(frame + '\n');
    for (const [node, peer] of this.peers) {
      if (node !== source) peer.send(bytes);
    }
  }

  private decode(frame: string): IEvent {
    const event = JSON.parse(frame) as IEvent;
    if (!event || !topics.has(event.topic) || !Number.isFinite(event.ts)
      || typeof event.nodeId !== 'string' || !NODE_ID.test(event.nodeId)
      || event.nodeId === this.nodeId || Buffer.byteLength(frame) > EVENT_LIMIT) {
      throw new VpsConfigError('Invalid cluster frame');
    }
    return event;
  }

  private dispatch(event: IEvent): void {
    this.subscriptions.get(event.topic)?.forEach(deliver => deliver(event));
  }

  async fetch(request: Request): Promise<Response> {
    if (this.closed || this.client || new URL(request.url).pathname !== CLUSTER_PATH) {
      return new Response(null, { status: 404 });
    }
    const auth = encoder.encode(request.headers.get('authorization') ?? '');
    const node = request.headers.get(NODE_HEADER) ?? '';
    if (auth.length !== this.authorization.length || !timingSafeEqual(auth, this.authorization)) {
      return new Response(null, { status: 401 });
    }
    if (!NODE_ID.test(node) || node === this.nodeId || request.signal.aborted) return new Response(null, { status: 400 });
    if (request.method === 'GET') return this.open(node, request.signal);
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    return this.receive(request, node);
  }

  private async receive(request: Request, node: string): Promise<Response> {
    const peer = this.peers.get(node);
    if (!peer || request.headers.get(SESSION_HEADER) !== peer.id) return new Response(null, { status: 409 });

    try {
      const lines = await readBatch(request);
      const events = lines.map(line => this.decode(line));
      if (!lines.length || events.some(event => event.nodeId !== node)) return new Response(null, { status: 400 });
      if (this.peers.get(node) !== peer) return new Response(null, { status: 409 });
      for (const event of events) {
        this.dispatch(event);
        this.broadcast(JSON.stringify(event), node);
      }
      return new Response(null, { status: 204 });
    } catch {
      // safe: Malformed or interrupted uploads are rejected as a whole before delivery.
      return new Response(null, { status: 400 });
    }
  }

  private open(node: string, signal: AbortSignal): Response {
    this.peers.get(node)?.close();
    if (this.peers.size >= 32) return new Response(null, { status: 503 });
    // Both sides may have missed invalidations during a partition.
    this.options.invalidate();
    this.broadcast(reset);
    const id = crypto.randomUUID();
    let output: ReadableStreamDefaultController<Uint8Array>;
    let timer: ReturnType<typeof setInterval>;
    let close: () => void;
    const detach = (cancelled: boolean) => {
      if (this.peers.get(node)?.id !== id) return;
      signal.removeEventListener('abort', close);
      clearInterval(timer);
      this.peers.delete(node);
      if (!cancelled) output.close();
    };
    close = () => detach(false);
    const send = (bytes: Uint8Array) => {
      // Discard a slow stream and let it rejoin with a fresh cache.
      if ((output.desiredSize ?? 0) < bytes.byteLength) close();
      else output.enqueue(bytes);
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
      },
      cancel: () => detach(true),
    }, new ByteLengthQueuingStrategy({ highWaterMark: 128 * 1024 }));
    const heartbeat = encoder.encode('\n');
    timer = setInterval(() => send(heartbeat), HEARTBEAT_MS);
    timer.unref();
    signal.addEventListener('abort', close, { once: true });
    this.peers.set(node, { id, send, close });
    send(heartbeat);
    return new Response(stream, {
      headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', [SESSION_HEADER]: id },
    });
  }
}
