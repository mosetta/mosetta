import { Errors } from '@mosetta/core';
import { BEACON_MAX_BYTES } from './beaconLimits';
import { TelemetryHandle } from './requestTrace';
import { TelemetrySanitizer } from './sanitize';
import type {
  IClientTelemetryConfig,
  ITelemetry,
  ITelemetryContext,
  ITelemetryEvent,
  ITelemetryEventInput,
  ITelemetryTileContext,
} from './types';

interface IBrowserLikeWindow {
  location?: { readonly host?: string; readonly pathname?: string };
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

interface IBrowserLikeDocument {
  visibilityState?: string;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

interface IBrowserLikeNavigator {
  sendBeacon?(url: string, data?: string | Blob): boolean;
}

export interface IClientTelemetryOptions {
  /** Periodic flush interval in milliseconds (default 4000). */
  readonly flushIntervalMs?: number;
  /** Fast flush debounce when an error event is recorded (default 500). */
  readonly errorFlushMs?: number;
  /** Maximum buffered events per flush batch (default 40). */
  readonly maxBatchSize?: number;
  /** Maximum total buffered events before dropping oldest (default 200). */
  readonly maxBufferSize?: number;
  /** Attach global window error / unhandledrejection + pagehide listeners (default true). */
  readonly autoAttach?: boolean;
  /** Custom fetch implementation for tests. */
  readonly fetchImpl?: typeof fetch;
  /** Custom sendBeacon function for tests. */
  readonly sendBeacon?: (url: string, body: string) => boolean;
}

const DEFAULT_FLUSH_MS = 4000;
const DEFAULT_ERROR_FLUSH_MS = 500;
const DEFAULT_MAX_BATCH = 40;
const DEFAULT_MAX_BUFFER = 200;

function resolveBeacon(options: IClientTelemetryOptions): ((url: string, body: string) => boolean) | null {
  if (options.sendBeacon) return options.sendBeacon;
  const nav = (globalThis as { navigator?: IBrowserLikeNavigator }).navigator;
  if (nav && typeof nav.sendBeacon === 'function') {
    return (url: string, body: string) => nav.sendBeacon!(url, body);
  }
  return null;
}

function resolveFetch(options: IClientTelemetryOptions): typeof fetch | null {
  if (options.fetchImpl) return options.fetchImpl;
  return typeof fetch === 'function' ? fetch.bind(globalThis) : null;
}

function buildClientContext(config: IClientTelemetryConfig): ITelemetryContext {
  const win = (globalThis as { window?: IBrowserLikeWindow }).window;
  return {
    projectId: config.projectId ?? '',
    traceId: config.traceId,
    route: config.route ?? '',
    pageId: config.pageId ?? '',
    host: config.host ?? win?.location?.host ?? '',
    path: config.path ?? win?.location?.pathname ?? '',
    stage: 'client',
  };
}

/**
 * Browser-side telemetry batcher bound to the page's distributed traceId and HMAC ingest token.
 * Buffers events in memory and ships them via sendBeacon / keepalive fetch on the page origin.
 */
export class ClientTelemetry {
  readonly config: IClientTelemetryConfig;

  readonly handle: ITelemetry;

  private readonly flushIntervalMs: number;

  private readonly errorFlushMs: number;

  private readonly maxBatchSize: number;

  private readonly maxBufferSize: number;

  private readonly fetchImpl: typeof fetch | null;

  private readonly beaconImpl: ((url: string, body: string) => boolean) | null;

  private readonly queue: ITelemetryEvent[] = [];

  private readonly recentErrorAt = new Map<string, number>();

  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  private disposed = false;

  private detachListeners: (() => void) | null = null;

  constructor(config: IClientTelemetryConfig, options: IClientTelemetryOptions = {}) {
    this.config = { ...config, ingestUrl: '/__mosetta__/t' };
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_MS;
    this.errorFlushMs = options.errorFlushMs ?? DEFAULT_ERROR_FLUSH_MS;
    this.maxBatchSize = Math.min(100, Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH));
    this.maxBufferSize = options.maxBufferSize ?? DEFAULT_MAX_BUFFER;
    this.fetchImpl = resolveFetch(options);
    this.beaconImpl = resolveBeacon(options);

    this.handle = new TelemetryHandle(
      (event) => {
        this.enqueue(event);
      },
      buildClientContext(config),
      () => this.flush(),
    );

    if (options.autoAttach !== false) this.attachGlobalListeners();
  }

  /** Number of events waiting to be flushed. */
  get pendingCount(): number {
    return this.queue.length;
  }

  private isDuplicateError(event: ITelemetryEvent): boolean {
    if (event.kind !== 'error' || !event.errorFingerprint) return false;
    const now = Date.now();
    const prev = this.recentErrorAt.get(event.errorFingerprint) ?? 0;
    if (now - prev < 2000) return true;
    this.recentErrorAt.set(event.errorFingerprint, now);
    if (this.recentErrorAt.size > 64) this.recentErrorAt.clear();
    return false;
  }

  /** Push a normalized event directly into the browser buffer. */
  enqueue(event: ITelemetryEvent): void {
    if (this.disposed || this.isDuplicateError(event)) return;
    if (this.queue.length >= this.maxBufferSize) this.queue.shift();
    this.queue.push(event);
    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
      return;
    }
    const delay = event.kind === 'error' || event.level === 'error' ? this.errorFlushMs : this.flushIntervalMs;
    this.scheduleFlush(delay);
  }

  /** Record a raw event input with client defaults. */
  record(input: ITelemetryEventInput): void {
    const ev = TelemetrySanitizer.normalizeEvent(input, buildClientContext(this.config));
    if (ev) this.enqueue(ev);
  }

  /** Create a child handle scoped to a specific tile/node on the page. */
  forTile(tile: ITelemetryTileContext): ITelemetry {
    return this.handle.child({ stage: 'client', tile });
  }

  private scheduleFlush(delayMs: number): void {
    if (this.flushTimer !== null) {
      if (delayMs > this.errorFlushMs) return;
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delayMs);
  }

  private tryBeacon(payload: string): boolean {
    if (!this.beaconImpl) return false;
    try {
      return this.beaconImpl(this.config.ingestUrl, payload);
    } catch {
      // fallback: beacon delivery failed; caller may fall through to keepalive fetch or drop safely
      return false;
    }
  }

  /** Flush pending events immediately. Uses sendBeacon on unload, keepalive fetch otherwise. */
  async flush(preferBeacon = false): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.queue.length === 0 || !this.config.ingestUrl) return;
    const batch = this.queue.splice(0, this.maxBatchSize);
    await this.deliver(batch, preferBeacon);
  }

  private async deliver(batch: readonly ITelemetryEvent[], preferBeacon: boolean): Promise<void> {
    const payload = JSON.stringify({ token: this.config.ingestToken, events: batch });
    if (new TextEncoder().encode(payload).byteLength > BEACON_MAX_BYTES) {
      if (batch.length > 1) {
        const half = Math.floor(batch.length / 2);
        await Promise.all([this.deliver(batch.slice(0, half), preferBeacon), this.deliver(batch.slice(half), preferBeacon)]);
      }
      return;
    }

    if (preferBeacon && this.tryBeacon(payload)) return;

    if (this.fetchImpl) {
      try {
        // Match the content type used by sendBeacon.
        await this.fetchImpl(this.config.ingestUrl, {
          method: 'POST',
          headers: { 'content-type': 'text/plain;charset=UTF-8' },
          body: payload,
          keepalive: true,
        });
        return;
      } catch {
        // safe: drop silently so telemetry transport failures never disrupt the host site
        return;
      }
    }
    this.tryBeacon(payload);
  }

  private handleWindowError(raw: unknown): void {
    const ev = raw as { error?: unknown; message?: string; filename?: string; lineno?: number; colno?: number } | null;
    const err = ev?.error ?? (ev?.message ? Errors.toError(ev.message) : 'window error');
    const attrs: Record<string, unknown> = {};
    if (ev?.filename) attrs.filename = ev.filename;
    if (typeof ev?.lineno === 'number') attrs.lineno = ev.lineno;
    if (typeof ev?.colno === 'number') attrs.colno = ev.colno;
    this.handle.error(err, attrs, 'client.error');
  }

  private handleUnhandledRejection(raw: unknown): void {
    const ev = raw as { reason?: unknown } | null;
    const info = TelemetrySanitizer.extractErrorInfo(ev?.reason ?? 'unhandled rejection');
    this.handle.error(ev?.reason ?? info.message, { unhandledRejection: true }, 'client.error');
  }

  private attachGlobalListeners(): void {
    const win = (globalThis as { window?: IBrowserLikeWindow }).window;
    const doc = (globalThis as { document?: IBrowserLikeDocument }).document;
    if (!win?.addEventListener) return;

    const onError = (raw: unknown): void => this.handleWindowError(raw);
    const onRejection = (raw: unknown): void => this.handleUnhandledRejection(raw);
    const onPageHide = (): void => {
      void this.flush(true);
    };
    const onVisibility = (): void => {
      if (doc?.visibilityState === 'hidden') void this.flush(true);
    };

    win.addEventListener('error', onError);
    win.addEventListener('unhandledrejection', onRejection);
    win.addEventListener('pagehide', onPageHide);
    doc?.addEventListener?.('visibilitychange', onVisibility);

    this.detachListeners = () => {
      win.removeEventListener?.('error', onError);
      win.removeEventListener?.('unhandledrejection', onRejection);
      win.removeEventListener?.('pagehide', onPageHide);
      doc?.removeEventListener?.('visibilitychange', onVisibility);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    void this.flush(true);
    this.disposed = true;
    this.detachListeners?.();
    this.detachListeners = null;
  }
}
