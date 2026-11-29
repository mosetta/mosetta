import { NatsConnectionError, NatsTimeoutError, NatsValidationError } from './errors';
import type { INatsMessage } from './natsProtocol';

export interface INatsWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
}

export interface INatsWsClientOptions {
  /** WebSocket endpoint(s), e.g. `ws://nats:8080` or comma-separated list. */
  readonly url: string | readonly string[];
  readonly authToken?: string;
  readonly name?: string;
  readonly reconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly requestTimeoutMs?: number;
  readonly webSocketFactory?: (url: string) => INatsWebSocketLike;
  readonly onError?: (error: Error) => void;
}

export interface INatsPublishOptions {
  readonly reply?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface INatsSubscribeOptions {
  readonly queue?: string;
}

export interface INatsSubscription {
  readonly subject: string;
  readonly sid: string;
  unsubscribe(): void;
}

export type TNatsMessageHandler = (message: INatsMessage) => void | Promise<void>;

export interface INatsPendingWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const ENCODER = new TextEncoder();

export function normalizeNatsWsUrls(raw: string | readonly string[]): string[] {
  const list = typeof raw === 'string' ? raw.split(',') : [...raw];
  const urls = list.map((u) => u.trim()).filter(Boolean);
  if (urls.length === 0) {
    throw new NatsValidationError('NatsWsClient requires at least one ws:// or wss:// URL', 'url');
  }
  for (const url of urls) {
    if (!/^wss?:\/\//i.test(url)) {
      throw new NatsValidationError(`NatsWsClient URL must start with ws:// or wss:// (got ${JSON.stringify(url)})`, 'url');
    }
  }
  return urls;
}

export function defaultNatsWebSocketFactory(url: string): INatsWebSocketLike {
  const Ctor = (globalThis as unknown as { WebSocket?: new (u: string) => INatsWebSocketLike }).WebSocket;
  if (!Ctor) {
    throw new NatsConnectionError('Global WebSocket API is not available in this runtime', { retryable: false });
  }
  return new Ctor(url);
}

export function decodeNatsWsDataSync(data: unknown): Uint8Array | Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return ENCODER.encode(data);
  if (data && typeof (data as { arrayBuffer?: unknown }).arrayBuffer === 'function') {
    return (data as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer().then((ab) => new Uint8Array(ab));
  }
  return new Uint8Array(0);
}

export function enqueueNatsWaiter(
  queue: INatsPendingWaiter[],
  timeoutMs: number,
  timeoutMessage: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const entry: INatsPendingWaiter = {
      resolve: () => {
        clearTimeout(entry.timer);
        resolve();
      },
      reject: (err) => {
        clearTimeout(entry.timer);
        reject(err);
      },
      timer: setTimeout(() => {
        const idx = queue.indexOf(entry);
        if (idx >= 0) queue.splice(idx, 1);
        reject(new NatsTimeoutError(timeoutMessage));
      }, timeoutMs),
    };
    queue.push(entry);
  });
}

export function drainNatsWaiters(queue: INatsPendingWaiter[], error?: Error): void {
  while (queue.length > 0) {
    const entry = queue.shift()!;
    if (error) entry.reject(error);
    else entry.resolve();
  }
}
