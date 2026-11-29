import { describe, expect, it } from 'vitest';
import { ClickHouseTelemetryStore } from '../src/clickhouse';
import { RequestTrace, TraceIdGenerator } from '../src/index';
import { INGEST_SECRET_HEADER, TelemetryIngestController } from '../src/ingest';
import { MemoryTelemetryStore } from '../src/memory';
import {
  TelemetryQueryCompiler,
  TelemetryQueryError,
  TelemetryQueryEvaluator,
  TelemetryQueryParser,
  TelemetryTimeRangeParser,
} from '../src/query';

const BASE_HOUR_MS = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
const isoAt = (offsetMs: number): string => new Date(BASE_HOUR_MS + offsetMs).toISOString();
const bucketAt = (offsetMs: number): string => new Date(BASE_HOUR_MS + offsetMs).toISOString().replace(/\.\d{3}Z$/, 'Z');

async function seedShopStore(): Promise<MemoryTelemetryStore> {
  const store = new MemoryTelemetryStore(500);
  const t1 = TraceIdGenerator.newTraceId(BASE_HOUR_MS + 1_000);
  const t2 = TraceIdGenerator.newTraceId(BASE_HOUR_MS + 4 * 60_000 + 30_000);
  const t3 = TraceIdGenerator.newTraceId(BASE_HOUR_MS + 6 * 60_000 + 10_000);

  const tr1 = new RequestTrace({ projectId: 'shop', traceId: t1, visitorHash: 'v1', route: '/product/:id', path: '/product/42' });
  tr1.step('request.start', 'edge', { ts: isoAt(1_000), durationMs: 0 });
  tr1.step('ssr.render', 'ssr', { ts: isoAt(1_040), durationMs: 40, statusCode: 200, tileName: 'productCard', attrs: { productId: 'sku-red-42', tier: 'pro' } });
  tr1.step('client.error', 'client', { ts: isoAt(2_000), durationMs: 0, kind: 'error', level: 'error', tileName: 'likeButton', message: 'Checkout timeout for sku-red-42', attrs: { productId: 'sku-red-42', status: 'declined' } });

  const tr2 = new RequestTrace({ projectId: 'shop', traceId: t2, visitorHash: 'v2', route: '/product/:id', path: '/product/99' });
  tr2.step('request.start', 'edge', { ts: isoAt(4 * 60_000 + 30_000), durationMs: 0 });
  tr2.step('ssr.render', 'ssr', { ts: isoAt(4 * 60_000 + 30_250), durationMs: 250, statusCode: 200, tileName: 'productCard', attrs: { productId: 'sku-blue-99', tier: 'free' } });

  const tr3 = new RequestTrace({ projectId: 'shop', traceId: t3, visitorHash: 'v1', route: '/checkout', path: '/checkout' });
  tr3.step('request.start', 'edge', { ts: isoAt(6 * 60_000 + 10_000), durationMs: 0 });
  tr3.step('action.error', 'action', { ts: isoAt(6 * 60_000 + 10_600), kind: 'error', level: 'error', durationMs: 600, statusCode: 503, tileName: 'payButton', message: 'Gateway unavailable', attrs: { productId: 'sku-red-42' } });

  await store.writeBatch([...tr1.toEvents(), ...tr2.toEvents(), ...tr3.toEvents()]);
  return store;
}

describe('@mosetta/telemetry/query parser, evaluator & compiler', () => {
  it('supports selectors, wildcards, data.* prefix, OR, NOT/-, numeric units, and has: existence', async () => {
    const store = await seedShopStore();

    const r1 = await store.query({ projectId: 'shop', q: 'route = /product/* productId = sku-red-*' });
    expect(r1.total).toBe(2);
    expect(r1.events.map((e) => e.name).sort()).toEqual(['client.error', 'ssr.render']);

    const r2 = await store.query({ projectId: 'shop', q: 'event=*error* data.status=declined' });
    expect(r2.total).toBe(1);
    expect(r2.events[0].tileName).toBe('likeButton');

    const r3 = await store.query({ projectId: 'shop', q: '(duration > 200ms OR status >= 500) -route=/checkout' });
    expect(r3.total).toBe(1);
    expect(r3.events[0].durationMs).toBe(250);

    const r4 = await store.query({ projectId: 'shop', q: 'duration >= 0.5s' });
    expect(r4.total).toBe(1);
    expect(r4.events[0].name).toBe('action.error');

    const r5 = await store.query({ projectId: 'shop', q: 'NOT route=/checkout tier!=* level=info' });
    expect(r5.total).toBe(2);

    const r6 = await store.query({ projectId: 'shop', q: '"Checkout timeout" has:productId' });
    expect(r6.total).toBe(1);
  });

  it('executes scalar, grouped table, and timeseries aggregations across all metric functions', async () => {
    const store = await seedShopStore();

    const scalar = await store.aggregate({ projectId: 'shop', q: 'level=error | stats count(), traces, visitors, errors' });
    expect(scalar.kind).toBe('scalar');
    expect(scalar.rows).toEqual([{ count: 2, traces: 2, visitors: 1, errors: 2 }]);

    const stats = await store.aggregate({
      projectId: 'shop',
      q: 'duration > 0 | p50(duration), p95(duration), avg(duration), min(duration), max(duration), sum(duration) by route | sort count asc | limit 10',
    });
    expect(stats.kind).toBe('table');
    expect(stats.rows).toHaveLength(2);
    const productRow = stats.rows.find((r) => r.route === '/product/:id');
    expect(productRow?.min_duration).toBe(40);
    expect(productRow?.max_duration).toBe(250);
    expect(productRow?.sum_duration).toBe(290);
    expect(productRow?.avg_duration).toBe(145);

    const ts = await store.aggregate({ projectId: 'shop', q: 'event=request.start | count, traces by time(5m)' });
    expect(ts.kind).toBe('timeseries');
    expect(ts.rows).toEqual([
      { _bucket: bucketAt(0), count: 2, traces: 2 },
      { _bucket: bucketAt(5 * 60_000), count: 1, traces: 1 },
    ]);

    // Zero matched scalar still yields one zeroed row
    const emptyScalar = await store.aggregate({ projectId: 'shop', q: 'route=/none | count, p95(duration)' });
    expect(emptyScalar.rows).toEqual([{ count: 0, p95_duration: 0 }]);
  });

  it('rejects invalid syntax with accurate offsets and manipulates pipe/time clauses cleanly', () => {
    const badParen = TelemetryQueryParser.parse('level=error AND (route=/a');
    expect(badParen.ok).toBe(false);
    if (!badParen.ok) expect(badParen.error).toContain(')');

    expect(TelemetryQueryParser.parse('duration=notanumber').ok).toBe(false);
    expect(TelemetryQueryParser.parse('level=error | bogusfn by route').ok).toBe(false);
    expect(TelemetryQueryParser.parse('"unterminated').ok).toBe(false);
    expect(TelemetryQueryParser.parse('()').ok).toBe(false);
    expect(TelemetryQueryParser.parse('level=error AND').ok).toBe(false);
    expect(TelemetryQueryParser.parse('level=error | sort count').ok).toBe(false);
    expect(TelemetryQueryParser.parse('a'.repeat(1100)).ok).toBe(false);
    expect(TelemetryQueryParser.parse('').ok).toBe(true);

    expect(TelemetryTimeRangeParser.extractFilterPart('level=error route=/a/* | count by tile')).toBe('level=error route=/a/*');
    expect(TelemetryTimeRangeParser.splitPipe('msg="a | b" | count')).toEqual({ filter: 'msg="a | b"', pipe: '| count' });
    expect(TelemetryTimeRangeParser.appendQueryFilter('level=error | count by tile', 'route', '/product/:id')).toBe('level=error route=/product/:id | count by tile');
    expect(TelemetryTimeRangeParser.appendQueryFilter('level=error', 'msg', 'like failed')).toBe('level=error msg="like failed"');
    expect(TelemetryTimeRangeParser.appendQueryFilter('level=error route=/a', 'route', '/a')).toBe('level=error route=/a');
  });

  it('handles last= and ts>= / ts< windows and compiles parameterized ClickHouse SQL', async () => {
    const fixedNow = Date.UTC(2026, 10, 27, 20, 10, 0);
    const parsedRel = TelemetryQueryParser.parse('last=30m ts>=-1h level=error | count by route', { nowMs: fixedNow });
    expect(parsedRel.ok).toBe(true);
    if (parsedRel.ok) {
      expect(parsedRel.query.timeRange).toEqual({ kind: 'relative', durationMs: 30 * 60_000, label: '30m' });
      expect(TelemetryTimeRangeParser.resolveQueryTimeBounds(parsedRel.query, { nowMs: fixedNow }).from).toBe('2026-11-27T19:40:00.000Z');
      const compiled = TelemetryQueryCompiler.compileFilterToClickHouse(parsedRel.query.filter, 'tq');
      expect(compiled.sql).toContain('ts >= parseDateTime64BestEffort({tq_0:String}, 3, \'UTC\')');
      expect(compiled.params.tq_0).toBe('2026-11-27T19:10:00.000Z');
    }

    expect(TelemetryTimeRangeParser.setQueryTimeRange('level=error | count by route', '24h')).toBe('last=24h level=error | count by route');
    expect(TelemetryTimeRangeParser.extractQueryTimeRange('last=30m level=error')).toBe('30m');
    expect(TelemetryTimeRangeParser.extractQueryTimeRange('ts>=2026-11-28 level=error')).toBe('custom');
    expect(TelemetryTimeRangeParser.extractQueryTimeRange('level=error')).toBeNull();

    const pinned = TelemetryTimeRangeParser.pinQueryTimeRange('last=1h level=error | count by route', '2026-11-27T19:10:00.000Z', '2026-11-27T20:10:00.000Z');
    expect(pinned).toBe('ts>=2026-11-27T19:10:00Z ts<=2026-11-27T20:10:00Z level=error | count by route');
    expect(TelemetryQueryEvaluator.describeTimeWindow(pinned, fixedNow).isPinned).toBe(true);
    expect(TelemetryQueryEvaluator.describeTimeWindow('last=all', fixedNow)).toEqual({ isPinned: false, isAll: true });

    const parsed = TelemetryQueryParser.parse('route=/product/* event=*error path=*a*b* productId=sku-42 | count, p95(duration) by route, data.tier | limit 25');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const filterSql = TelemetryQueryCompiler.compileFilterToClickHouse(parsed.query.filter, 'qf');
    expect(filterSql.sql).toContain('startsWith(lowerUTF8(route)');
    expect(filterSql.sql).toContain('endsWith(lowerUTF8(name)');
    expect(filterSql.sql).toContain('ilike(path');
    expect(filterSql.sql).toContain('attrs_str[');

    const plan = TelemetryQueryCompiler.compileAggregateToClickHouse(parsed.query, 'WHERE project_id = {project_id:String}', { project_id: 'shop' });
    expect(plan.kind).toBe('table');
    expect(plan.sql).toContain('GROUP BY _g0, _g1');
    expect(plan.sql).toContain('LIMIT 25');

    const ch = new ClickHouseTelemetryStore({
      url: 'http://clickhouse.internal:8123',
      fetchImpl: (_url, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        if (body.includes('SELECT count() AS c')) return Promise.resolve(new Response('{"c":12}\n', { status: 200 }));
        if (body.includes('GROUP BY _g0')) return Promise.resolve(new Response('{"_g0":"/product/:id","_g1":"pro","_m0":"12","_m1":"184.5"}\n', { status: 200 }));
        return Promise.resolve(new Response('', { status: 200 }));
      },
    });
    const res = await ch.aggregate({ projectId: 'shop', q: 'level=error | count, p95(duration) by route, data.tier' });
    expect(res.rows).toEqual([{ route: '/product/:id', 'data.tier': 'pro', count: 12, p95_duration: 184.5 }]);
  });

  it('streams live SSE events via /v1/tail with query filter and rejects invalid tail queries', async () => {
    const store = new MemoryTelemetryStore(100);
    const service = new TelemetryIngestController({ store, secret: 'tail-secret', flushIntervalMs: 0 });
    try {
      const badTail = await service.handle(new Request('http://localhost/v1/tail?projectId=shop&q=' + encodeURIComponent('(unclosed'), {
        headers: { [INGEST_SECRET_HEADER]: 'tail-secret' },
      }));
      expect(badTail.status).toBe(400);
      expect((await badTail.json()).error.code).toBe('INVALID_QUERY');

      const ac = new AbortController();
      const tailRes = await service.handle(new Request('http://localhost/v1/tail?projectId=shop&q=level=error', {
        headers: { [INGEST_SECRET_HEADER]: 'tail-secret' },
        signal: ac.signal,
      }));
      expect(tailRes.status).toBe(200);
      const reader = tailRes.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first).toContain(': connected');

      await service.handle(new Request('http://localhost/v1/server', {
        method: 'POST',
        headers: { [INGEST_SECRET_HEADER]: 'tail-secret' },
        body: JSON.stringify({
          events: [
            { projectId: 'shop', traceId: 't1', name: 'info.ev', level: 'info' },
            { projectId: 'shop', traceId: 't1', name: 'err.ev', kind: 'error', level: 'error' },
          ],
        }),
      }));

      const second = new TextDecoder().decode((await reader.read()).value);
      expect(second).toContain('err.ev');
      expect(second).not.toContain('info.ev');
      ac.abort();
      await reader.cancel();
    } finally {
      await service.close();
    }
  });

  it('throws TelemetryQueryError from MemoryTelemetryStore on invalid q', async () => {
    const store = new MemoryTelemetryStore(100);
    await expect(store.query({ projectId: 'shop', q: 'duration=abc' })).rejects.toBeInstanceOf(TelemetryQueryError);
    await expect(store.pipeline({ projectId: 'shop', q: 'last>1h' })).rejects.toBeInstanceOf(TelemetryQueryError);
    await expect(store.aggregate({ projectId: 'shop', q: 'level=error | bogus' })).rejects.toBeInstanceOf(TelemetryQueryError);
  });
});
