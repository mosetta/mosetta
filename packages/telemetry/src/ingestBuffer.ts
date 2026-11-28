import { Errors } from '@mosetta/core';
import type { ITelemetryEventSchema } from './schemaTypes';
import { TelemetrySchemaValidator } from './schemaValidator';
import type {
  ITelemetryBatchResult,
  ITelemetryEvent,
  ITelemetryStore,
  TTelemetryListener,
} from './types';

export interface ITelemetryIngestStats {
  readonly buffered: number;
  readonly accepted: number;
  readonly dropped: number;
  readonly flushed: number;
  readonly flushErrors: number;
}

export interface ITelemetryIngestBufferOptions {
  readonly store: ITelemetryStore;
  readonly flushIntervalMs: number;
  readonly flushBatchSize: number;
  readonly maxBufferSize: number;
}

interface IProjectSchemaEntry {
  readonly hash: string;
  readonly byName: ReadonlyMap<string, ITelemetryEventSchema>;
}

/** Manages RAM buffering, drop-on-overload batch flushing, live SSE listeners, and soft-strict project schemas. */
export class TelemetryIngestBuffer {
  private readonly store: ITelemetryStore;

  private readonly flushBatchSize: number;

  private readonly maxBufferSize: number;

  private readonly buffer: ITelemetryEvent[] = [];

  private readonly liveListeners = new Map<string, Set<TTelemetryListener>>();

  private readonly projectSchemas = new Map<string, IProjectSchemaEntry>();

  private timer: ReturnType<typeof setInterval> | null = null;

  private flushing = false;

  private acceptedTotal = 0;

  private droppedTotal = 0;

  private flushedTotal = 0;

  private flushErrors = 0;

  constructor(options: ITelemetryIngestBufferOptions) {
    this.store = options.store;
    this.flushBatchSize = options.flushBatchSize;
    this.maxBufferSize = options.maxBufferSize;
    if (options.flushIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, options.flushIntervalMs);
      (this.timer as unknown as { unref?(): void }).unref?.();
    }
  }

  get stats(): ITelemetryIngestStats {
    return {
      buffered: this.buffer.length,
      accepted: this.acceptedTotal,
      dropped: this.droppedTotal,
      flushed: this.flushedTotal,
      flushErrors: this.flushErrors,
    };
  }

  setProjectSchema(projectId: string, events: readonly ITelemetryEventSchema[], hash = ''): void {
    if (!projectId) return;
    const clean = TelemetrySchemaValidator.serializeEvents(events);
    const byName = new Map<string, ITelemetryEventSchema>();
    for (const ev of clean) byName.set(ev.name, ev);
    this.projectSchemas.set(projectId, { hash, byName });
  }

  applyProjectSchema(ev: ITelemetryEvent): ITelemetryEvent {
    const schema = this.projectSchemas.get(ev.projectId)?.byName.get(ev.name);
    if (!schema) return ev;
    const validated = TelemetrySchemaValidator.validateEventAttrs(schema, ev.attrs);
    return { ...ev, attrs: validated.attrs };
  }

  enqueue(events: readonly ITelemetryEvent[]): ITelemetryBatchResult {
    let accepted = 0;
    let dropped = 0;
    const byProject = new Map<string, ITelemetryEvent[]>();

    for (const ev of events) {
      if (this.buffer.length >= this.maxBufferSize) {
        dropped++;
        this.droppedTotal++;
        continue;
      }
      this.buffer.push(ev);
      accepted++;
      this.acceptedTotal++;

      const list = byProject.get(ev.projectId);
      if (list) list.push(ev);
      else byProject.set(ev.projectId, [ev]);
    }

    for (const [projectId, projectEvents] of byProject) {
      const subs = this.liveListeners.get(projectId);
      if (subs) {
        for (const fn of subs) fn(projectEvents);
      }
    }

    if (this.buffer.length >= this.flushBatchSize) {
      void this.flush();
    }
    return { accepted, dropped };
  }

  async flush(): Promise<number> {
    if (this.flushing || this.buffer.length === 0) return 0;
    this.flushing = true;
    let written = 0;
    try {
      while (this.buffer.length > 0) {
        const batch = this.buffer.splice(0, this.flushBatchSize);
        try {
          await this.store.writeBatch(batch);
          written += batch.length;
          this.flushedTotal += batch.length;
        } catch (err) {
          this.recordFlushFailure(batch, Errors.toError(err));
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
    return written;
  }

  private recordFlushFailure(batch: readonly ITelemetryEvent[], error: Error): void {
    this.flushErrors++;
    if (this.flushErrors <= 5 || this.flushErrors % 20 === 0) {
      console.error('[mosetta telemetry-ingest] flush failed:', error.message);
    }
    if (this.buffer.length + batch.length <= Math.floor(this.maxBufferSize * 0.75)) {
      this.buffer.unshift(...batch);
    } else {
      this.droppedTotal += batch.length;
    }
  }

  subscribe(projectId: string, listener: TTelemetryListener): () => void {
    let set = this.liveListeners.get(projectId);
    if (!set) {
      set = new Set();
      this.liveListeners.set(projectId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.liveListeners.delete(projectId);
    };
  }

  async close(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
    await this.store.close?.();
  }
}
