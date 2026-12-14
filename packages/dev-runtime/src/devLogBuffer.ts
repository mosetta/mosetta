import type { ITelemetryEvent, ITelemetrySink } from '@mosetta/telemetry-core';

type TLogListener = (events: readonly ITelemetryEvent[]) => void;

/** Fixed-size process-local log. No persistent storage or query language. */
export class DevLogBuffer implements ITelemetrySink {
  private readonly entries: ITelemetryEvent[] = [];

  private readonly listeners = new Set<TLogListener>();

  private cursor = 0;

  constructor(private readonly capacity = 1000, private readonly remote?: ITelemetrySink) {}

  emit(events: readonly ITelemetryEvent[]): void {
    for (const event of events) {
      this.entries[this.cursor] = event;
      this.cursor = (this.cursor + 1) % this.capacity;
    }
    if (this.remote) {
      this.remote.emit(events);
      void this.remote.flush?.().catch(() => undefined);
    }
    for (const listener of this.listeners) listener(events);
  }

  private matches(event: ITelemetryEvent, params: URLSearchParams): boolean {
    for (const field of ['traceId', 'level', 'stage', 'name', 'route'] as const) {
      if (params.get(field) && params.get(field) !== event[field]) return false;
    }
    const from = params.get('from');
    const to = params.get('to');
    if ((from && event.ts < from) || (to && event.ts > to)) return false;
    const search = params.get('q')?.toLowerCase();
    return !search || JSON.stringify(event).toLowerCase().includes(search);
  }

  read(params: URLSearchParams): ITelemetryEvent[] {
    const limit = Math.max(1, Math.min(500, Number(params.get('limit')) || 50));
    const out: ITelemetryEvent[] = [];
    for (let i = 1; i <= this.entries.length && out.length < limit; i++) {
      const event = this.entries[(this.cursor + this.capacity - i) % this.capacity];
      if (this.matches(event, params)) out.push(event);
    }
    return out;
  }

  tail(params: URLSearchParams, signal: AbortSignal): Response {
    const encoder = new TextEncoder();
    let unsubscribe: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const listener: TLogListener = (batch) => {
          const events = batch.filter((event) => this.matches(event, params));
          if (events.length) controller.enqueue(encoder.encode('data: ' + JSON.stringify(events) + '\n\n'));
        };
        const close = () => {
          unsubscribe(); controller.close();
        };
        unsubscribe = () => {
          this.listeners.delete(listener);
          signal.removeEventListener('abort', close);
        };
        if (signal.aborted) return close();
        controller.enqueue(encoder.encode(': connected\n\n'));
        this.listeners.add(listener);
        signal.addEventListener('abort', close, { once: true });
      },
      cancel: () => unsubscribe(),
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  }
}
