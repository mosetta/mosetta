import { createTelemetryHandle } from './requestTrace';
import { extractErrorInfo, normalizeEvent } from './sanitize';
import type { IClientTelemetryConfig, ITelemetry, ITelemetryContext, ITelemetryEvent, ITelemetryEventInput } from './types';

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

/**
 * Browser-side telemetry batcher bound to the page's distributed traceId and HMAC ingest token.
 * Buffers events in memory and ships them via sendBeacon / keepalive fetch with zero worker load.
 */
export class ClientTelemetry {
  readonly config: IClientTelemetryConfig;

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

  readonly handle: ITelemetry;

  constructor(config: IClientTelemetryConfig, options: IClientTelemetryOptions = {}) {
    this.config = config;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_MS;
    this.errorFlushMs = options.errorFlushMs ?? DEFAULT_ERROR_FLUSH_MS;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH;
    this.maxBufferSize = options.maxBufferSize ?? DEFAULT_MAX_BUFFER;
    this.fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const nav = (globalThis as { navigator?: IBrowserLikeNavigator }).navigator;
    this.beaconImpl = options.sendBeacon
      ?? (nav && typeof nav.sendBeacon === 'function'
        ? (url: string, body: string) => nav.sendBeacon!(url, body)
        : null);

    const win = (globalThis as { window?: IBrowserLikeWindow }).window;
    const baseContext: ITelemetryContext = {
      projectId: config.projectId ?? '',
      traceId: config.traceId,
      route: config.route ?? '',
      pageId: config.pageId ?? '',
      host: config.host ?? win?.location?.host ?? '',
      path: config.path ?? win?.location?.pathname ?? '',
      stage: 'client',
    };

    this.handle = createTelemetryHandle(
      (event) => {
        this.enqueue(event);
      },
      baseContext,
      () => this.flush(),
    );

    if (options.autoAttach !== false) this.attachGlobalListeners();
  }

  /** Number of events waiting to be flushed. */
  get pendingCount(): number {
    return this.queue.length;
  }

  /** Push a normalized event directly into the browser buffer. */
  enqueue(event: ITelemetryEvent): void {
    if (this.disposed) return;
    // Deduplicate rapid bursts of the same client error within 2 seconds.
    if (event.kind === 'error' && event.errorFingerprint) {
      const now = Date.now();
      const prev = this.recentErrorAt.get(event.errorFingerprint) ?? 0;
      if (now - prev < 2000) return;
      this.recentErrorAt.set(event.errorFingerprint, now);
      if (this.recentErrorAt.size > 64) this.recentErrorAt.clear();
    }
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
    const win = (globalThis as { window?: IBrowserLikeWindow }).window;
    const ev = normalizeEvent(input, {
      projectId: this.config.projectId ?? '',
      traceId: this.config.traceId,
      route: this.config.route ?? '',
      pageId: this.config.pageId ?? '',
      host: this.config.host ?? win?.location?.host ?? '',
      path: this.config.path ?? win?.location?.pathname ?? '',
      stage: 'client',
    });
    if (ev) this.enqueue(ev);
  }

  /** Create a child handle scoped to a specific tile/node on the page. */
  forTile(tile: { readonly brand?: string; readonly name?: string; readonly version?: string; readonly side?: string; readonly nodeId?: string }): ITelemetry {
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

  /** Flush pending events immediately. Uses sendBeacon on unload, keepalive fetch otherwise. */
  async flush(preferBeacon = false): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.queue.length === 0 || !this.config.ingestUrl) return;
    const batch = this.queue.splice(0, this.maxBatchSize);
    const payload = JSON.stringify({ token: this.config.ingestToken, events: batch });

    if (preferBeacon && this.beaconImpl) {
      try {
        if (this.beaconImpl(this.config.ingestUrl, payload)) return;
      } catch {
        // Fall through to keepalive fetch
      }
    }

    if (this.fetchImpl) {
      try {
        // text/plain avoids CORS preflight OPTIONS when posting cross-origin to ingest.<platform>
        await this.fetchImpl(this.config.ingestUrl, {
          method: 'POST',
          headers: { 'content-type': 'text/plain;charset=UTF-8' },
          body: payload,
          keepalive: true,
        });
        return;
      } catch {
        // Drop silently: telemetry must never break the host site
      }
    } else if (this.beaconImpl) {
      try {
        this.beaconImpl(this.config.ingestUrl, payload);
      } catch {
        // Drop silently
      }
    }
  }

  private attachGlobalListeners(): void {
    const win = (globalThis as { window?: IBrowserLikeWindow }).window;
    const doc = (globalThis as { document?: IBrowserLikeDocument }).document;
    if (!win?.addEventListener) return;

    const onError = (raw: unknown): void => {
      const ev = raw as { error?: unknown; message?: string; filename?: string; lineno?: number; colno?: number } | null;
      const err = ev?.error ?? (ev?.message ? new Error(ev.message) : 'window error');
      this.handle.error(err, {
        ...(ev?.filename ? { filename: ev.filename } : {}),
        ...(typeof ev?.lineno === 'number' ? { lineno: ev.lineno } : {}),
        ...(typeof ev?.colno === 'number' ? { colno: ev.colno } : {}),
      }, 'client.error');
    };

    const onRejection = (raw: unknown): void => {
      const ev = raw as { reason?: unknown } | null;
      const info = extractErrorInfo(ev?.reason ?? 'unhandled rejection');
      this.handle.error(ev?.reason ?? info.message, { unhandledRejection: true }, 'client.error');
    };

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
