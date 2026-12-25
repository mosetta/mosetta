import { describe, expect, it } from 'vitest';
import {
  RequestTrace,
  TelemetryHandle,
  TelemetrySanitizer,
  TraceIdGenerator,
} from '../src/index';

describe('@mosetta/telemetry-core', () => {
  it('generates monotonic UUIDv7 trace IDs with extractable millisecond timestamps and span IDs', () => {
    const t0 = Date.UTC(2026, 10, 27, 18, 30, 12, 345);
    const id = TraceIdGenerator.newTraceId(t0);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(TraceIdGenerator.traceTimestampMs(id)).toBe(t0);
    expect(TraceIdGenerator.traceTimestampMs('not-a-uuid')).toBeNull();
    expect(TraceIdGenerator.newSpanId()).toMatch(/^[0-9a-f]{16}$/);
  });

  it('preserves every allowed code unit and redacts before trimming and clipping', () => {
    const clean = TelemetrySanitizer.redactText;
    for (let code = 0; code <= 0xff; code++) {
      const text = String.fromCharCode(code);
      const expected = code < 32 && ![9, 10, 13].includes(code) ? ' ' : text;
      expect(clean('A' + text + text + 'B')).toBe('A' + expected + expected + 'B');
    }
    expect(clean('  😀世\u0000a\u0001\u0002b \n')).toBe('😀世 a  b');
    expect(clean('  abc\u0000Bearer abcdefgh123456\u001fend', 14)).toBe('abc [REDACTED]');
    expect(clean('a'.repeat(512) + 'x', 512)).toBe('a'.repeat(512));
    expect(clean('')).toBe('');
    expect(clean(undefined)).toBe('');
  });

  it('redacts secrets, rejects dynamic high-cardinality keys, and bounds attr size', () => {
    expect(TelemetrySanitizer.redactText('failed with Bearer eyJhbGciOiJIUzI1NiJ9 and sk-live_1234567890')).toBe(
      'failed with [REDACTED] and [REDACTED]',
    );
    expect(TelemetrySanitizer.isValidAttrKey('productId')).toBe(true);
    expect(TelemetrySanitizer.isValidAttrKey('item_550e8400-e29b-41d4-a716-446655440000')).toBe(false);
    expect(TelemetrySanitizer.isValidAttrKey('order_12345678')).toBe(false);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const attrs = TelemetrySanitizer.sanitizeAttrs({
      productId: 'sku-red-42',
      apiKey: 'secret-value',
      item_550e8400e29b41d4a716446655440000: 'should-drop',
      count: 3,
      ok: true,
      nested: { a: 1 },
      nanVal: Number.NaN,
      circ: circular,
    });
    expect(attrs.productId).toBe('sku-red-42');
    expect(attrs.apiKey).toBe('[REDACTED]');
    expect(attrs.count).toBe(3);
    expect(attrs.nested).toBe('{"a":1}');
    expect(Object.keys(attrs)).not.toContain('item_550e8400e29b41d4a716446655440000');
    expect(Object.keys(attrs)).not.toContain('nanVal');
    expect(Object.keys(attrs)).not.toContain('circ');
    expect(TelemetrySanitizer.sanitizeAttrs(null)).toEqual({});
  });

  it('produces identical error fingerprints across dynamic IDs and numbers', () => {
    const fp1 = TelemetrySanitizer.errorFingerprint({ tileName: 'likeBtn', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 12345' });
    const fp2 = TelemetrySanitizer.errorFingerprint({ tileName: 'likeBtn', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 99887' });
    const fp3 = TelemetrySanitizer.errorFingerprint({ tileName: 'cart', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 12345' });
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  it('accumulates server RequestTrace steps into one envelope and backfills resolved route/project', () => {
    const emitted: unknown[] = [];
    const trace = new RequestTrace({ host: 'shop.mosetta.org', path: '/product/42' });
    trace.step('request.start', 'edge');
    trace.enrich({ projectId: 'proj-shop', visitorHash: 'v_abc' });
    trace.step('request.passed', 'gate');
    trace.enrich({ route: '/product/:id', pageId: 'page_product' });
    trace.step('route.matched', 'route', { attrs: { productId: 'sku-42' } });
    trace.error('ssr.error', 'ssr', new Error('boom'), { section: 'hero' }, 500);
    trace.finish({ emit: (batch) => emitted.push(...batch) }, 200);
    // Second finish is idempotent
    trace.finish({ emit: (batch) => emitted.push(...batch) }, 200);

    expect(emitted).toHaveLength(5);
    for (const ev of emitted as Array<{ projectId: string; route: string; pageId: string; traceId: string }>) {
      expect(ev.projectId).toBe('proj-shop');
      expect(ev.route).toBe('/product/:id');
      expect(ev.pageId).toBe('page_product');
      expect(ev.traceId).toBe(trace.traceId);
    }

    const handleEvents: string[] = [];
    const handle = new TelemetryHandle((ev) => handleEvents.push(`${ev.kind}:${ev.name}:${ev.level}`), { projectId: 'p1' });
    handle.log('warn', 'slow query', { ms: 500 }, 'db.warn');
    handle.metric('render.ms', 18.5);
    expect(handleEvents).toEqual(['log:db.warn:warn', 'metric:render.ms:info']);
  });

  it('carries scope attrs on every event, backfills them onto earlier steps and lets an event win', () => {
    const emitted: Array<{ name: string; attrs: Record<string, unknown> }> = [];
    const scope = { experiments: '{"@mosetta/experiments:pricing_split":"bold"}', experimentsPreview: true };
    const trace = new RequestTrace({ host: 'shop.test', path: '/pricing' });
    trace.step('request.start', 'edge', { attrs: { method: 'GET' } });
    trace.enrich({ attrs: scope });
    trace.step('ssr.render', 'ssr');
    trace.step('exposure', 'route', { attrs: { experiments: '{"@mosetta/experiments:pricing_split":"A"}', branch: 'B' } });
    trace.handle({ stage: 'ssr' }).event('tile.custom', { cta: 'buy' });
    trace.finish({ emit: (batch) => emitted.push(...batch.map(({ name, attrs }) => ({ name, attrs }))) }, 200);
    expect(emitted).toEqual([
      { name: 'request.start', attrs: { ...scope, method: 'GET' } },
      { name: 'ssr.render', attrs: { ...scope, offsetMs: 0 } },
      { name: 'exposure', attrs: { ...scope, experiments: '{"@mosetta/experiments:pricing_split":"A"}', branch: 'B' } },
      { name: 'tile.custom', attrs: { ...scope, cta: 'buy' } },
      { name: 'request.end', attrs: scope },
    ]);
  });

  it('stamps offsetMs on ssr, action, error and custom action.phase events including cross-hop UUIDv7 offsets', () => {
    const t0 = Date.now() - 200;
    const rootTraceId = TraceIdGenerator.newTraceId(t0);
    const hopStart = t0 + 40;
    const hopTrace = new RequestTrace({ projectId: 'proj-1', traceId: rootTraceId, stage: 'action' }, hopStart);
    const handle = hopTrace.handle({ stage: 'action' });
    handle.event('action.phase', { phase: 'catalog.read' }, { durationMs: 12, ts: new Date(hopStart + 30).toISOString() });
    handle.event('action.phase', { phase: 'explicit', offsetMs: 9 }, { durationMs: 5, ts: new Date(hopStart + 30).toISOString() });
    hopTrace.step('action.ok', 'action', { statusCode: 200, attrs: { actionName: 'read' } });
    hopTrace.error('action.error', 'action', new Error('boom'), { actionName: 'read' }, 500);

    const events = hopTrace.toEvents();
    expect(events.find(e => e.name === 'action.phase' && e.attrs.phase === 'catalog.read')?.attrs.offsetMs).toBe(58);
    expect(events.find(e => e.name === 'action.phase' && e.attrs.phase === 'explicit')?.attrs.offsetMs).toBe(9);
    expect(events.find(e => e.name === 'action.ok')?.attrs.offsetMs).toBe(40);
    expect(events.find(e => e.name === 'action.error')?.attrs.offsetMs).toBe(40);

    // Synthetic/ancient UUIDv7 falls back safely to 0-based offsets.
    const skewed = new RequestTrace({ projectId: 'proj-1', traceId: '01950000-0000-7000-8000-000000000044', stage: 'edge' });
    skewed.step('ssr.degraded', 'ssr', { statusCode: 200 });
    skewed.step('action.call', 'action', { statusCode: 200 });
    expect(skewed.toEvents().map(e => [e.name, e.attrs.offsetMs])).toEqual([
      ['ssr.degraded', 0],
      ['action.call', 0],
    ]);
  });
});
