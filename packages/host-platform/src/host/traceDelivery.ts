import type { ITelemetrySink } from '@mosetta/telemetry-core';

interface ITraceWindow {
  readonly delay: number;
  pending?: Promise<void>;
}

const windows = new WeakMap<ITelemetrySink, ITraceWindow>();

/** Only periodic hosts opt in. Explicit beacon and transport flushes stay immediate. */
export function groupHostTraces(sink: ITelemetrySink, interval: number): void {
  if (interval > 0) windows.set(sink, { delay: Math.min(interval, 100) });
}

/** Keep every waitUntil alive through its own send without turning every response into an ingest call. */
export function flushHostTrace(sink: ITelemetrySink): Promise<void> | undefined {
  const window = windows.get(sink);
  if (!window) return sink.flush?.();
  return window.pending ??= new Promise<void>(resolve => {
    setTimeout(resolve, window.delay);
  }).then(() => {
    // A trace arriving during I/O belongs to the following delivery window.
    window.pending = undefined;
    return sink.flush?.();
  });
}
