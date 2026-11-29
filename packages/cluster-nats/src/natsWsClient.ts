import { Errors } from '@mosetta/core';
import { NatsConnectionError, NatsProtocolError, NatsTimeoutError } from './errors';
import { NatsWireEncoder, NatsWireParser } from './natsProtocol';
import type { INatsMessage, INatsServerInfo, TNatsServerFrame } from './natsProtocol';
import {
  decodeNatsWsDataSync,
  defaultNatsWebSocketFactory,
  drainNatsWaiters,
  enqueueNatsWaiter,
  normalizeNatsWsUrls,
} from './natsWsTypes';
import type {
  INatsPendingWaiter,
  INatsPublishOptions,
  INatsSubscribeOptions,
  INatsSubscription,
  INatsWebSocketLike,
  INatsWsClientOptions,
  TNatsMessageHandler,
} from './natsWsTypes';

export type {
  INatsPublishOptions,
  INatsSubscribeOptions,
  INatsSubscription,
  INatsWebSocketLike,
  INatsWsClientOptions,
  TNatsMessageHandler,
};

interface IActiveSub {
  readonly subject: string;
  readonly sid: string;
  readonly queue?: string;
  readonly handler: TNatsMessageHandler;
}

interface IResolvedConfig {
  readonly urls: readonly string[];
  readonly authToken?: string;
  readonly clientName?: string;
  readonly reconnectDelayMs: number;
  readonly maxReconnectDelayMs: number;
  readonly defaultRequestTimeoutMs: number;
  readonly wsFactory: (url: string) => INatsWebSocketLike;
  readonly onError?: (error: Error) => void;
}

const WS_OPEN = 1;
const ENCODER = new TextEncoder();

/**
 * Resilient zero-dependency NATS client speaking the standard NATS protocol over Web Standard WebSockets.
 * Verifies CONNECT via PING/PONG, reconnects with backoff, and re-subscribes active subjects automatically.
 */
export class NatsWsClient {
  private readonly cfg: IResolvedConfig;

  private readonly parser = new NatsWireParser();

  private readonly subs = new Map<string, IActiveSub>();

  private readonly pendingPongs: INatsPendingWaiter[] = [];

  private readonly readyWaiters: INatsPendingWaiter[] = [];

  private readonly inboxPrefix = `_INBOX.${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

  private readonly state = {
    ws: null as INatsWebSocketLike | null,
    serverInfo: null as INatsServerInfo | null,
    connected: false,
    handshaking: false,
    closed: false,
    urlIndex: 0,
    reconnectAttempt: 0,
    reconnectTimer: null as ReturnType<typeof setTimeout> | null,
    nextSid: 1,
    nextInbox: 1,
  };

  constructor(options: INatsWsClientOptions) {
    const reconnectDelayMs = Math.max(50, options.reconnectDelayMs ?? 250);
    this.cfg = {
      urls: normalizeNatsWsUrls(options.url),
      authToken: options.authToken?.trim() || undefined,
      clientName: options.name?.trim() || undefined,
      reconnectDelayMs,
      maxReconnectDelayMs: Math.max(reconnectDelayMs, options.maxReconnectDelayMs ?? 5_000),
      defaultRequestTimeoutMs: Math.max(100, options.requestTimeoutMs ?? 3_000),
      wsFactory: options.webSocketFactory ?? defaultNatsWebSocketFactory,
      onError: options.onError,
    };
  }

  get isConnected(): boolean {
    return this.state.connected && this.state.ws?.readyState === WS_OPEN;
  }

  get info(): INatsServerInfo | null {
    return this.state.serverInfo;
  }

  /** Opens the WebSocket connection (idempotent) and resolves once INFO+CONNECT+PING/PONG completes. */
  connect(timeoutMs = this.cfg.defaultRequestTimeoutMs): Promise<void> {
    if (this.state.closed) return Promise.reject(new NatsConnectionError('NatsWsClient is closed', { retryable: false }));
    if (this.isConnected) return Promise.resolve();
    this.ensureConnecting();
    return enqueueNatsWaiter(this.readyWaiters, timeoutMs, `Timed out connecting to NATS after ${timeoutMs}ms`);
  }

  /** Publishes a message if connected; returns `true` if written to socket, `false` when offline. */
  publish(subject: string, payload: Uint8Array | string = new Uint8Array(0), options?: INatsPublishOptions): boolean {
    const bytes = typeof payload === 'string' ? ENCODER.encode(payload) : payload;
    const frame = NatsWireEncoder.pub(subject, bytes, options);
    if (!this.isConnected || !this.state.ws) {
      if (!this.state.closed) this.ensureConnecting();
      return false;
    }
    this.state.ws.send(frame);
    return true;
  }

  subscribe(subject: string, handler: TNatsMessageHandler, options?: INatsSubscribeOptions): INatsSubscription {
    NatsWireEncoder.assertSubject(subject);
    const sid = String(this.state.nextSid++);
    this.subs.set(sid, { subject, sid, queue: options?.queue, handler });
    if (this.isConnected && this.state.ws) this.state.ws.send(NatsWireEncoder.sub(subject, sid, options?.queue));
    else if (!this.state.closed) this.ensureConnecting();
    return {
      subject,
      sid,
      unsubscribe: () => {
        if (!this.subs.delete(sid)) return;
        if (this.isConnected && this.state.ws) this.state.ws.send(NatsWireEncoder.unsub(sid));
      },
    };
  }

  async request(
    subject: string,
    payload: Uint8Array | string = new Uint8Array(0),
    options?: { readonly timeoutMs?: number; readonly headers?: Readonly<Record<string, string>> },
  ): Promise<INatsMessage> {
    const timeoutMs = options?.timeoutMs ?? this.cfg.defaultRequestTimeoutMs;
    await this.connect(timeoutMs);
    const reply = `${this.inboxPrefix}.${this.state.nextInbox++}`;
    return new Promise<INatsMessage>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let sub: INatsSubscription | undefined;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        sub?.unsubscribe();
        fn();
      };
      timer = setTimeout(() => done(() => reject(new NatsTimeoutError(`NATS request to "${subject}" timed out after ${timeoutMs}ms`))), timeoutMs);
      sub = this.subscribe(reply, (msg) => {
        if (msg.headers?.['Nats-Status']?.startsWith('503')) {
          done(() => reject(new NatsConnectionError(`No NATS responders for "${subject}"`, { status: 503 })));
          return;
        }
        done(() => resolve(msg));
      });
      if (!this.publish(subject, payload, { reply, headers: options?.headers })) {
        done(() => reject(new NatsConnectionError(`Cannot send NATS request to "${subject}": not connected`)));
      }
    });
  }

  async flush(timeoutMs = this.cfg.defaultRequestTimeoutMs): Promise<void> {
    await this.connect(timeoutMs);
    if (!this.isConnected || !this.state.ws) throw new NatsConnectionError('Cannot flush: NATS client is not connected');
    const waiter = enqueueNatsWaiter(this.pendingPongs, timeoutMs, `NATS flush timed out after ${timeoutMs}ms`);
    this.state.ws.send(NatsWireEncoder.ping());
    return waiter;
  }

  close(): void {
    this.state.closed = true;
    this.state.connected = false;
    this.state.handshaking = false;
    if (this.state.reconnectTimer) {
      clearTimeout(this.state.reconnectTimer);
      this.state.reconnectTimer = null;
    }
    this.subs.clear();
    const err = new NatsConnectionError('NatsWsClient closed', { retryable: false });
    drainNatsWaiters(this.pendingPongs, err);
    drainNatsWaiters(this.readyWaiters, err);
    const socket = this.state.ws;
    this.state.ws = null;
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close(1000, 'client closed');
    } catch {
      // safe: socket may already be closed or closing
    }
  }

  private ensureConnecting(): void {
    if (this.state.closed || this.state.ws || this.state.reconnectTimer) return;
    const url = this.cfg.urls[this.state.urlIndex % this.cfg.urls.length];
    this.state.urlIndex += 1;
    let socket: INatsWebSocketLike;
    try {
      socket = this.cfg.wsFactory(url);
    } catch (error) {
      this.cfg.onError?.(Errors.toError(error));
      this.scheduleReconnect();
      return;
    }
    socket.binaryType = 'arraybuffer';
    this.state.ws = socket;
    this.state.handshaking = false;
    this.parser.reset();
    let asyncChain: Promise<void> | null = null;
    const consumeBytes = (bytes: Uint8Array): void => {
      try {
        for (const frame of this.parser.push(bytes)) this.handleFrame(socket, frame);
      } catch (error) {
        this.cfg.onError?.(Errors.toError(error));
      }
    };
    socket.onmessage = (event) => {
      const decoded = decodeNatsWsDataSync(event.data);
      if (decoded instanceof Uint8Array && !asyncChain) {
        consumeBytes(decoded);
        return;
      }
      asyncChain = (asyncChain ?? Promise.resolve()).then(async () => consumeBytes(await decoded));
    };
    socket.onerror = () => this.cfg.onError?.(new NatsConnectionError(`NATS WebSocket error on ${url}`));
    socket.onclose = () => {
      if (this.state.ws !== socket) return;
      this.state.ws = null;
      this.state.connected = false;
      this.state.handshaking = false;
      drainNatsWaiters(this.pendingPongs, new NatsConnectionError(`NATS connection closed (${url})`));
      if (!this.state.closed) this.scheduleReconnect();
    };
  }

  private handleFrame(socket: INatsWebSocketLike, frame: TNatsServerFrame): void {
    if (frame.type === 'INFO') {
      this.state.serverInfo = frame.info;
      this.state.handshaking = true;
      socket.send(NatsWireEncoder.connect({
        verbose: false,
        pedantic: false,
        headers: true,
        no_responders: true,
        protocol: 1,
        lang: 'typescript',
        version: '0.0.1',
        ...(this.cfg.clientName ? { name: this.cfg.clientName } : {}),
        ...(this.cfg.authToken ? { auth_token: this.cfg.authToken } : {}),
      }));
      socket.send(NatsWireEncoder.ping());
    } else if (frame.type === 'PING') {
      socket.send(NatsWireEncoder.pong());
    } else if (frame.type === 'PONG') {
      if (this.state.handshaking) {
        this.state.handshaking = false;
        this.state.connected = true;
        this.state.reconnectAttempt = 0;
        for (const sub of this.subs.values()) socket.send(NatsWireEncoder.sub(sub.subject, sub.sid, sub.queue));
        drainNatsWaiters(this.readyWaiters);
      } else {
        this.pendingPongs.shift()?.resolve();
      }
    } else if (frame.type === 'ERR') {
      const err = new NatsProtocolError(`NATS server error: ${frame.error}`);
      this.state.handshaking = false;
      this.cfg.onError?.(err);
      drainNatsWaiters(this.readyWaiters, err);
    } else if (frame.type === 'MSG') {
      const sub = this.subs.get(frame.message.sid);
      if (sub) Promise.resolve(sub.handler(frame.message)).catch((error) => this.cfg.onError?.(Errors.toError(error)));
    }
  }

  private scheduleReconnect(): void {
    if (this.state.closed || this.state.reconnectTimer) return;
    const delay = Math.min(this.cfg.reconnectDelayMs * 2 ** Math.min(this.state.reconnectAttempt, 6), this.cfg.maxReconnectDelayMs);
    this.state.reconnectAttempt += 1;
    this.state.reconnectTimer = setTimeout(() => {
      this.state.reconnectTimer = null;
      this.ensureConnecting();
    }, delay);
  }
}
