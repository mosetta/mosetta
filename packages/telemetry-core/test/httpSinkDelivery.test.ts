import { describe, expect, it, vi } from 'vitest';
import { HttpTelemetrySink } from '../src/httpSink';
import { RequestTrace } from '../src/requestTrace';
import type { ITelemetryEvent } from '../src/types';

function envelope(projectId: string, phases: number): readonly ITelemetryEvent[] {
  const trace = new RequestTrace({ projectId, host: `${projectId}.test`, stage: 'action' });
  const handle = trace.handle();
  handle.event('workbench.action.start', { actionName: 'listPages' });
  for (let i = 0; i < phases; i++) handle.event('workbench.action.phase', { actionName: 'listPages', phase: `p${i}` }, { durationMs: i });
  handle.event('workbench.action.end', { actionName: 'listPages' }, { statusCode: 200 });
  const out: ITelemetryEvent[] = [];
  trace.finish({ emit: (events) => out.push(...events) });
  return out;
}

const bodies = (fetchImpl: ReturnType<typeof vi.fn>): Array<{ events: ITelemetryEvent[] }> => fetchImpl.mock.calls
  .map((call) => JSON.parse((call[1] as RequestInit).body as string) as { events: ITelemetryEvent[] });
const accepted = (): Promise<Response> => Promise.resolve(new Response(null, { status: 202 }));

describe('HttpTelemetrySink delivery', () => {
  it('coalesces requests that finish in the same task before sending', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('{"accepted":1}', { status: 202 })));
    const sink = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret: 'example', fetchImpl });
    sink.emit(envelope('proj-a', 2));
    const first = sink.flush();
    expect(fetchImpl).not.toHaveBeenCalled();
    sink.emit(envelope('proj-b', 2));
    const second = sink.flush();
    await Promise.all([first, second]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [batch] = bodies(fetchImpl);
    expect(batch.events.filter((ev) => ev.name === 'workbench.action.end').map((ev) => ev.projectId)).toEqual(['proj-a', 'proj-b']);
    expect(new Set(batch.events.map((ev) => `${ev.projectId}:${ev.traceId}`)).size).toBe(2);
    expect(sink.pending).toBe(0);
    expect(sink.dropped).toBe(0);
  });

  it('keeps a request waitUntil open until its own events were delivered', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return new Response(null, { status: 202 });
    });
    const sink = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret: 'example', fetchImpl });
    sink.emit(envelope('proj-a', 1));
    const a = sink.flush();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    sink.emit(envelope('proj-b', 1));
    let bSettled = false;
    const b = sink.flush().then(() => {
      bSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(bSettled).toBe(false);
    release();
    await Promise.all([a, b]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(bodies(fetchImpl)[1].events.at(-1)).toMatchObject({ name: 'workbench.action.end', projectId: 'proj-b' });
  });

  it('abandons a stalled delivery and resumes with the next cycle', async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init!.signal!);
      // The first call ignores its signal and never settles; later calls succeed.
      return signals.length === 1 ? new Promise<Response>(() => undefined) : Promise.resolve(new Response(null, { status: 202 }));
    });
    const sink = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret: 'example', fetchImpl, requestTimeoutMs: 20 });
    const stalled = envelope('proj-a', 1);
    sink.emit(stalled);
    await sink.flush();
    expect(signals[0].aborted).toBe(true);
    expect(sink.dropped).toBe(stalled.length);
    sink.emit(envelope('proj-b', 1));
    await sink.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sink.pending).toBe(0);
  });

  it('rejects whole envelopes on overflow and never retries a failed batch', async () => {
    const fetchImpl = vi.fn(accepted);
    const sink = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret: 'example', fetchImpl, maxBatchSize: 10, maxBufferSize: 10 });
    const a = envelope('proj-a', 4); // 6 events
    const b = envelope('proj-b', 4); // would overflow by 2
    sink.emit(a);
    sink.emit(b);
    expect(sink.pending).toBe(a.length);
    expect(sink.dropped).toBe(b.length);
    await sink.flush();
    const sent = bodies(fetchImpl).flatMap((batch) => batch.events);
    expect(sent.map((ev) => ev.projectId)).toEqual(a.map(() => 'proj-a'));
    expect(sent.at(-1)?.name).toBe('workbench.action.end');

    const failing = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
    const lossy = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret: 'example', fetchImpl: failing });
    lossy.emit(a);
    await lossy.flush();
    await lossy.flush();
    expect(failing).toHaveBeenCalledTimes(1);
    expect(lossy.dropped).toBe(a.length);
  });

  it('splits batches below the collector body limit and releases unread replies', async () => {
    const cancel = vi.fn(() => Promise.resolve());
    const fetchImpl = vi.fn(() => {
      const res = new Response('{"accepted":0}', { status: 202 });
      Object.defineProperty(res, 'body', { value: { cancel } });
      return Promise.resolve(res);
    });
    const sink = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret: 'example', fetchImpl, maxBatchBytes: 8 * 1024 });
    const big = Array.from({ length: 40 }, (_, i) => envelope(`proj-${i % 2 ? 'b' : 'a'}`, 0).map((ev) => ({ ...ev, message: '界'.repeat(300) }))).flat();
    sink.emit(big);
    await sink.flush();
    const sizes = bodies(fetchImpl).map(body => new TextEncoder().encode(JSON.stringify(body)).byteLength);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(8 * 1024);
    expect(bodies(fetchImpl).flatMap((batch) => batch.events)).toHaveLength(big.length);
    expect(cancel).toHaveBeenCalledTimes(fetchImpl.mock.calls.length);
    expect(JSON.stringify(bodies(fetchImpl))).not.toContain('example');
  });

  it('rejects a trace larger than the entire buffer, including its final event', async () => {
    const fetchImpl = vi.fn(accepted);
    const sink = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret: 'example', fetchImpl, maxBufferSize: 3 });
    const tooLarge = envelope('proj-a', 2);
    sink.emit(tooLarge);
    expect(sink.pending).toBe(0);
    expect(sink.dropped).toBe(tooLarge.length);
    sink.emit(envelope('proj-b', 1));
    await sink.flush();
    expect(bodies(fetchImpl).flatMap(batch => batch.events.map(event => event.projectId))).toEqual(Array(3).fill('proj-b'));
  });

  it('skips individual oversized or invalid events while preserving the exact byte limit and later batches', async () => {
    const fetchImpl = vi.fn(accepted);
    const event = { ...envelope('proj-a', 1)[0], message: '界'.repeat(128) };
    const maxBatchBytes = new TextEncoder().encode(JSON.stringify({ events: [event] })).byteLength;
    const sink = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret: 'example', fetchImpl, maxBatchBytes });
    const invalid = { ...event, attrs: {} as Record<string, unknown> };
    invalid.attrs.loop = invalid;
    sink.emit([event, { ...event, message: event.message + '!' }, invalid as ITelemetryEvent, event]);
    await sink.flush();
    expect(bodies(fetchImpl)).toEqual([{ events: [event] }, { events: [event] }]);
    expect(sink.pending).toBe(0);
    expect(sink.dropped).toBe(2);
  });

  it.each(['timeout', 'offline'])('settles the original prefix on %s and delivers a later request separately', async mode => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(accepted).mockImplementationOnce(() => mode === 'timeout'
        ? new Promise<Response>(() => undefined)
        : new Promise<Response>((_, reject) => setTimeout(() => reject(new Error('offline')), 10)));
      const sink = new HttpTelemetrySink({
        ingestUrl: 'https://collector.test', secret: 'example', fetchImpl, maxBatchSize: 2, requestTimeoutMs: 50,
      });
      const first = envelope('proj-a', 4);
      sink.emit(first);
      const done = sink.flush();
      await vi.advanceTimersByTimeAsync(1);
      const later = envelope('proj-b', 0);
      sink.emit(later);
      const queued = sink.flush();
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([done, queued]);
      expect(sink.dropped).toBe(first.length);
      expect(sink.pending).toBe(0);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(bodies(fetchImpl)[1].events).toEqual(later);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares a deadline across sequential batches within a cycle', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(() => new Promise<Response>(resolve => setTimeout(() => resolve(new Response(null, { status: 202 })), 30)));
      const sink = new HttpTelemetrySink({
        ingestUrl: 'https://collector.test', secret: 'example', fetchImpl, maxBatchSize: 2, requestTimeoutMs: 50,
      });
      sink.emit(envelope('proj-a', 4));
      const flushed = sink.flush();
      await vi.advanceTimersByTimeAsync(55);
      await flushed;
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(sink.pending).toBe(0);
      expect(sink.dropped).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
