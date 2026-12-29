import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushHostTrace, groupHostTraces } from '../src/host/traceDelivery';
import { hostTelemetryOf } from '../src/host/hostTelemetry';
import type { ITelemetrySink } from '@mosetta/telemetry-core';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function sink() {
  return { emit: vi.fn(), flush: vi.fn(() => Promise.resolve()) };
}

describe('trace delivery on long-lived hosts', () => {
  it('groups only periodic hosts by transport and never resets the first deadline', async () => {
    vi.useFakeTimers();
    const a = sink(), b = sink(), edge = sink();
    groupHostTraces(a, 1500);
    groupHostTraces(b, 10);
    groupHostTraces(edge, 0);
    const first = flushHostTrace(a);
    await flushHostTrace(edge);
    expect(edge.flush).toHaveBeenCalledTimes(1);
    expect(flushHostTrace({ emit() {} })).toBeUndefined();
    const other = flushHostTrace(b);
    await vi.advanceTimersByTimeAsync(99);
    await other;
    expect(b.flush).toHaveBeenCalledTimes(1);
    expect(a.flush).not.toHaveBeenCalled();
    expect(flushHostTrace(a)).toBe(first);
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(a.flush).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a separate promise for events arriving during a slow or failed delivery', async () => {
    vi.useFakeTimers();
    const a = sink();
    groupHostTraces(a, 1500);
    const block = Promise.withResolvers<void>();
    a.flush.mockImplementationOnce(() => block.promise);
    const early = flushHostTrace(a)!;
    await vi.advanceTimersByTimeAsync(100);
    const next = flushHostTrace(a)!;
    expect(early).not.toBe(next);
    const done = vi.fn();
    void next.then(done);
    block.reject(new Error('timeout'));
    await expect(early).rejects.toThrow('timeout');
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await next;
    expect(done).toHaveBeenCalledOnce();
    expect(a.flush).toHaveBeenCalledTimes(2);
  });

  it('preserves each envelope and waits for the collector while leaving direct flushes immediate', async () => {
    vi.useFakeTimers();
    const sent: string[][] = [];
    const block = Promise.withResolvers<Response>();
    const fetchImpl = vi.fn((_url: string, init: RequestInit) => {
      if (typeof init.body !== 'string') throw new Error('Expected serialized batch');
      const { events } = JSON.parse(init.body) as { events: { traceId: string }[] };
      sent.push(events.map(x => x.traceId));
      return sent.length === 1 ? block.promise : Promise.resolve(new Response(null, { status: 202 }));
    });
    vi.stubGlobal('fetch', fetchImpl);
    const env = { TELEMETRY_INGEST_URL: 'https://example.test', TELEMETRY_INGEST_SECRET: 'local-test' };
    const config = { flushIntervalMs: 1500 };
    const transport = hostTelemetryOf(env, config)!.sink;
    const submit = (key: string) => {
      transport.emit([{ traceId: key, projectId: key }] as Parameters<ITelemetrySink['emit']>[0]);
      return flushHostTrace(transport)!;
    };
    const first = submit('one');
    await vi.advanceTimersByTimeAsync(40);
    expect(hostTelemetryOf(env, config)!.sink).toBe(transport);
    expect(submit('two')).toBe(first);
    await vi.advanceTimersByTimeAsync(62);
    expect(sent).toEqual([['one', 'two']]);
    const second = submit('three');
    const finished = vi.fn();
    void second.then(finished);
    await vi.advanceTimersByTimeAsync(110);
    expect(finished).not.toHaveBeenCalled();
    block.resolve(new Response(null, { status: 202 }));
    await vi.advanceTimersByTimeAsync(2);
    await Promise.all([first, second]);
    expect(sent).toEqual([['one', 'two'], ['three']]);
    const scheduled = submit('four');
    const immediate = transport.flush!();
    await vi.advanceTimersByTimeAsync(2);
    await immediate;
    expect(sent[2]).toEqual(['four']);
    await vi.advanceTimersByTimeAsync(110);
    await scheduled;
    expect(sent).toHaveLength(3);
  });
});

it('isolates immediate sends across overlapping invocations and refreshes a rotated credential', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<Response>();
  const sent: string[] = [];
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get('x-mosetta-ingest-secret') ?? '');
    return sent.length === 1 ? pending.promise : Promise.resolve(new Response(null, { status: 202 }));
  }));
  const env = { TELEMETRY_INGEST_URL: 'http://127.0.0.1:9100', TELEMETRY_INGEST_SECRET: 'first' };
  const one = {}, two = {};
  const open = (invocation: object) => hostTelemetryOf(env, { invocation })!.sink;
  const submit = (transport: ITelemetrySink) => {
    transport.emit([{ projectId: 'demo' }] as Parameters<ITelemetrySink['emit']>[0]);
    return flushHostTrace(transport)!;
  };
  const first = open(one);
  expect(open(one)).toBe(first);
  const waiting = submit(first);
  await vi.advanceTimersByTimeAsync(0);
  const second = open(two);
  expect(second).not.toBe(first);
  const delivered = submit(second);
  await vi.advanceTimersByTimeAsync(1);
  await delivered;
  env.TELEMETRY_INGEST_SECRET = 'rotated';
  const next = open(two);
  expect(next).not.toBe(second);
  const rotated = submit(next);
  await vi.advanceTimersByTimeAsync(1);
  await rotated;
  expect(sent).toEqual(['first', 'first', 'rotated']);
  pending.resolve(new Response(null, { status: 503 }));
  await waiting;
  expect(vi.getTimerCount()).toBe(0);
});
