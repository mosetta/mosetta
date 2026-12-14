import { describe, expect, it, vi } from 'vitest';
import { ClientTelemetry } from '../src/client';
import { BEACON_MAX_BYTES } from '../src/beacon';
import { HttpTelemetrySink } from '../src/httpSink';
import { TelemetrySanitizer } from '../src/sanitize';

const event = TelemetrySanitizer.normalizeEvent({ name: 'client.test', level: 'info' })!;
const config = { ingestUrl: '/__mosetta__/t', ingestToken: 'token', traceId: 'trace' };

describe('first-party transports', () => {
  it('splits large UTF-8 payloads without losing events or exceeding the host limit', async () => {
    const bodies: string[] = [];
    const client = new ClientTelemetry(config, { autoAttach: false, sendBeacon: (_url, data) => {
      bodies.push(data);
      return true;
    } });
    for (let i = 0; i < 36; i++) client.record({ name: 'batch', message: '界'.repeat(800) });
    await client.flush(true);
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.every((body) => new TextEncoder().encode(body).length <= BEACON_MAX_BYTES)).toBe(true);
    expect(bodies.flatMap((body) => (JSON.parse(body) as { events: unknown[] }).events)).toHaveLength(36);
    client.dispose();
  });

  it('captures browser failures, flushes on hide and detaches listeners on disposal', () => {
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('navigator', { sendBeacon });
    try {
      const client = new ClientTelemetry(config);
      window.dispatchEvent(Object.assign(new Event('error'), { message: 'failure', filename: 'app.js', lineno: 1, colno: 2 }));
      window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error('failed promise') }));
      document.dispatchEvent(new Event('visibilitychange'));
      client.enqueue(event);
      window.dispatchEvent(new Event('pagehide'));
      expect(sendBeacon).toHaveBeenCalledTimes(2);
      client.dispose();
      window.dispatchEvent(new Event('error'));
      expect(client.pendingCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds queued batches while a request is pending and counts failed deliveries', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockRejectedValueOnce(new Error('offline'));
    const sink = new HttpTelemetrySink({
      ingestUrl: 'https://collector.test/v1/server', secret: 'example',
      fetchImpl, maxBatchSize: 2, maxBufferSize: 2, flushIntervalMs: 10000,
    });
    try {
      sink.emit([event, event, event]);
      expect(sink.dropped).toBe(1);
      await vi.waitFor(() => expect(sink.dropped).toBe(3));
      sink.emit([event]);
      expect(sink.pending).toBe(1);
      await sink.flush();
      expect(sink.dropped).toBe(4);
      expect(sink.pending).toBe(0);
    } finally {
      sink.close();
    }
  });
});

it('normalizes serialized cross-bundle event descriptors and strips invalid values', async () => {
  const { TelemetrySchemaValidator } = await import('../src/schemaValidator');
  const token = TelemetrySchemaValidator.defineEvent({
    name: 'checkout.add',
    fields: {
      key: { type: 'id' }, date: { type: 'date', required: true }, accepted: { type: 'boolean' },
      quantity: { type: 'number' }, label: { type: 'string', maxLength: 4 },
    },
  });
  const serialized = TelemetrySchemaValidator.serializeEvents([null, 'bad', token.schema, token]);
  expect(serialized).toEqual([token.schema]);
  expect(TelemetrySchemaValidator.validateEventAttrs(serialized[0], {
    key: 42, date: '2026-12-15', accepted: 'true', quantity: '3', label: 'cart',
  }).attrs).toEqual({ key: '42', date: '2026-12-15', accepted: true, quantity: 3, label: 'cart' });
  expect(TelemetrySchemaValidator.validateEventAttrs(serialized[0], {
    key: {}, date: 'today', accepted: 'yes', quantity: Infinity, label: {},
  })).toMatchObject({ attrs: {}, missingRequired: ['date'] });
});
