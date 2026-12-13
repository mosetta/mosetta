import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { TelemetryIngestBuffer } from '../src/ingestBuffer';
import { TelemetryNodeIngestServer } from '../src/ingestNode';
import { MemoryTelemetryStore } from '../src/memory';
import { RequestTrace } from '@mosetta/telemetry-core';

describe('ingest shutdown', () => {
  it('finishes the active store write before closing and stops accepting events', async () => {
    const store = new MemoryTelemetryStore();
    let release!: () => void;
    const writing = new Promise<void>(resolve => {
      release = resolve;
    });
    const write = vi.spyOn(store, 'writeBatch').mockImplementation(() => writing);
    const close = vi.fn(() => Promise.resolve());
    const buffer = new TelemetryIngestBuffer({ store: Object.assign(store, { close }), flushBatchSize: 1, maxBufferSize: 10, flushIntervalMs: 0 });
    const trace = new RequestTrace({ projectId: 'site' });
    trace.step('request.start', 'edge');
    const events = trace.toEvents();
    expect(buffer.enqueue(events)).toEqual({ accepted: 1, dropped: 0 });
    const stopped = buffer.close();
    expect(buffer.close()).toBe(stopped);
    expect(buffer.enqueue(events)).toEqual({ accepted: 0, dropped: 1 });
    expect(close).not.toHaveBeenCalled();
    release();
    await stopped;
    expect(write).toHaveBeenCalledExactlyOnceWith(events);
    expect(close).toHaveBeenCalledOnce();
    expect(buffer.stats).toMatchObject({ buffered: 0, flushed: 1, dropped: 1 });
  });

  it('closes an open tail stream without waiting for the viewer to disconnect', async () => {
    const instance = await TelemetryNodeIngestServer.start({
      store: new MemoryTelemetryStore(), secret: 'test', host: '127.0.0.1', port: 0, flushIntervalMs: 0, shutdownTimeoutMs: 1500,
    });
    try {
      const connected = await new Promise<http.IncomingMessage>((resolve, reject) => {
        http.get(`http://127.0.0.1:${instance.port}/v1/tail?projectId=site`, {
          headers: { 'x-mosetta-ingest-secret': 'test' }, agent: false,
        }, response => response.once('data', () => resolve(response))).once('error', reject);
      });
      const ended = new Promise<void>(resolve => connected.once('end', resolve));
      expect(connected.statusCode).toBe(200);
      await instance.close();
      await ended;
    } finally {
      await instance.close();
    }
  });
});
