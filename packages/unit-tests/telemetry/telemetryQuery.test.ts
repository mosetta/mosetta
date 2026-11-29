import { describe, expect, it } from 'vitest';
import { RequestTrace, TraceIdGenerator } from '@mosetta/telemetry';
import {
  TelemetryQueryCompiler,
  TelemetryQueryEvaluator,
  TelemetryQueryParser,
  TelemetryTimeRangeParser,
} from '@mosetta/telemetry/query';
import { MemoryTelemetryStore } from '@mosetta/telemetry/memory';
import { ClickHouseTelemetryStore } from '@mosetta/telemetry/clickhouse';
import { TelemetryNodeIngestServer } from '@mosetta/telemetry/ingest-node';
import { HttpTelemetryReader, HttpTelemetrySink } from '@mosetta/telemetry/remote';
import { handleHostTelemetry } from '../../host-platform/src/host';

// Anchor fixture timestamps to the previous whole UTC hour so they stay inside sanitize.ts's 24h clock-skew window forever.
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

describe('@mosetta/telemetry/query parser & evaluator', () => {
  it('supports whitespace-separated selectors, spaces around =, wildcards, unknown attr keys, data.* prefix, OR, negation, and duration units', async () => {
    const store = await seedShopStore();

    // Spaces around '=' + prefix/suffix/contains wildcards + unknown attr key auto-mapped to attrs
    const r1 = await store.query({
      projectId: 'shop',
      q: 'route = /product/* productId = sku-red-*',
    });
    expect(r1.total).toBe(2);
    expect(r1.events.map((e) => e.name).sort()).toEqual(['client.error', 'ssr.render']);

    // Leading and trailing wildcard + explicit data.status (collision with system statusCode)
    const r2 = await store.query({
      projectId: 'shop',
      q: 'event=*error* data.status=declined',
    });
    expect(r2.total).toBe(1);
    expect(r2.events[0].tileName).toBe('likeButton');

    // Numeric comparison with ms/s suffixes + OR + parentheses + negation
    const r3 = await store.query({
      projectId: 'shop',
      q: '(duration > 200ms OR status >= 500) -route=/checkout',
    });
    expect(r3.total).toBe(1);
    expect(r3.events[0].durationMs).toBe(250);

    // Seconds unit conversion
    const r4 = await store.query({
      projectId: 'shop',
      q: 'duration >= 0.5s',
    });
    expect(r4.total).toBe(1);
    expect(r4.events[0].name).toBe('action.error');

    // Quoted phrase search + has: existence
    const r5 = await store.query({
      projectId: 'shop',
      q: '"Checkout timeout" has:tier',
    });
    expect(r5.total).toBe(0);
    const r6 = await store.query({
      projectId: 'shop',
      q: '"Checkout timeout" has:productId',
    });
    expect(r6.total).toBe(1);
  });

  it('parses and runs | aggregation pipes (scalar, grouped table, and time buckets)', async () => {
    const store = await seedShopStore();

    // Scalar count
    const scalar = await store.aggregate({ projectId: 'shop', q: 'level=error | count, traces' });
    expect(scalar.kind).toBe('scalar');
    expect(scalar.rows).toEqual([{ count: 2, traces: 2 }]);

    // Grouped table with multiple metrics + p95
    const grouped = await store.aggregate({ projectId: 'shop', q: 'duration > 0 | count, p95(duration) by route | sort count desc' });
    expect(grouped.kind).toBe('table');
    expect(grouped.rows[0].route).toBe('/product/:id');
    expect(grouped.rows[0].count).toBe(2);
    expect(grouped.rows[1].route).toBe('/checkout');
    expect(grouped.rows[1].p95_duration).toBe(600);

    // Timeseries bucketing by 5m
    const ts = await store.aggregate({ projectId: 'shop', q: 'event=request.start | count, traces by time(5m)' });
    expect(ts.kind).toBe('timeseries');
    expect(ts.rows).toEqual([
      { _bucket: bucketAt(0), count: 2, traces: 2 },
      { _bucket: bucketAt(5 * 60_000), count: 1, traces: 1 },
    ]);
  });

  it('rejects invalid syntax with an error offset and manipulates pipes cleanly', () => {
    const bad1 = TelemetryQueryParser.parse('level=error AND (route=/a');
    expect(bad1.ok).toBe(false);
    if (!bad1.ok) expect(bad1.error).toContain(')');

    const bad2 = TelemetryQueryParser.parse('duration=notanumber');
    expect(bad2.ok).toBe(false);

    const bad3 = TelemetryQueryParser.parse('level=error | bogusfn by route');
    expect(bad3.ok).toBe(false);

    expect(TelemetryTimeRangeParser.extractFilterPart('level=error route=/a/* | count by tile')).toBe('level=error route=/a/*');
    expect(TelemetryTimeRangeParser.appendQueryFilter('level=error | count by tile', 'route', '/product/:id')).toBe('level=error route=/product/:id | count by tile');
    expect(TelemetryTimeRangeParser.appendQueryFilter('level=error', 'msg', 'like failed')).toBe('level=error msg="like failed"');
  });

  it('supports time inside query: last=30m|1h|24h|30d|all and ts>= / ts< absolute and relative bounds', async () => {
    const store = await seedShopStore();

    // Absolute ts bounds against fixture events
    const tsRange = await store.query({
      projectId: 'shop',
      q: `ts>=${bucketAt(4 * 60_000)} ts<${bucketAt(5 * 60_000)}`,
    });
    expect(tsRange.total).toBe(2);
    expect(tsRange.events.every((e) => e.route === '/product/:id')).toBe(true);

    // last=all overrides any external default `from`
    const allRes = await store.query({
      projectId: 'shop',
      from: '2099-01-01T00:00:00.000Z',
      q: 'last=all level=error',
    });
    expect(allRes.total).toBe(2);

    // Relative last=30m and ts>=-1h resolve cleanly and compile to parameterized ClickHouse ts bounds
    const fixedNow = Date.UTC(2026, 10, 27, 20, 10, 0);
    const parsedRel = TelemetryQueryParser.parse('last=30m ts>=-1h level=error | count by route', { nowMs: fixedNow });
    expect(parsedRel.ok).toBe(true);
    if (parsedRel.ok) {
      expect(parsedRel.query.timeRange).toEqual({ kind: 'relative', durationMs: 30 * 60_000, label: '30m' });
      expect(parsedRel.query.hasTsFilter).toBe(true);
      const bounds = TelemetryTimeRangeParser.resolveQueryTimeBounds(parsedRel.query, { nowMs: fixedNow });
      expect(bounds.from).toBe('2026-11-27T19:40:00.000Z');
      const compiled = TelemetryQueryCompiler.compileFilterToClickHouse(parsedRel.query.filter, 'tq');
      expect(compiled.sql).toContain('ts >= parseDateTime64BestEffort({tq_0:String}, 3, \'UTC\')');
      expect(compiled.params.tq_0).toBe('2026-11-27T19:10:00.000Z');
    }

    // Invalid last= or ts values produce helpful errors
    expect(TelemetryQueryParser.parse('last=bogus').ok).toBe(false);
    expect(TelemetryQueryParser.parse('last>1h').ok).toBe(false);
    expect(TelemetryQueryParser.parse('ts>=not-a-date').ok).toBe(false);

    // Helpers setQueryTimeRange / extractQueryTimeRange / pinQueryTimeRange / describeTimeWindow
    expect(TelemetryTimeRangeParser.setQueryTimeRange('level=error | count by route', '24h')).toBe('last=24h level=error | count by route');
    expect(TelemetryTimeRangeParser.setQueryTimeRange('last=1h level=error | count by route', '30d')).toBe('last=30d level=error | count by route');
    expect(TelemetryTimeRangeParser.extractQueryTimeRange('last=30m level=error')).toBe('30m');
    expect(TelemetryTimeRangeParser.extractQueryTimeRange('ts>=2026-11-28 level=error')).toBe('custom');
    expect(TelemetryTimeRangeParser.extractQueryTimeRange('level=error')).toBeNull();

    const pinned = TelemetryTimeRangeParser.pinQueryTimeRange('last=1h level=error | count by route', '2026-11-27T19:10:00.000Z', '2026-11-27T20:10:00.000Z');
    expect(pinned).toBe('ts>=2026-11-27T19:10:00Z ts<=2026-11-27T20:10:00Z level=error | count by route');

    const descDefault = TelemetryQueryEvaluator.describeTimeWindow('level=error', fixedNow);
    expect(descDefault).toEqual({ fromMs: fixedNow - 3_600_000, toMs: fixedNow, isPinned: false, isAll: false });
    const descPinned = TelemetryQueryEvaluator.describeTimeWindow(pinned, fixedNow);
    expect(descPinned).toEqual({
      fromMs: Date.UTC(2026, 10, 27, 19, 10, 0),
      toMs: Date.UTC(2026, 10, 27, 20, 10, 0),
      isPinned: true,
      isAll: false,
    });
    expect(TelemetryQueryEvaluator.describeTimeWindow('last=all level=error', fixedNow)).toEqual({ isPinned: false, isAll: true });
  });

  it('compiles wildcards, exact Bloom-friendly attrs, and aggregations into 100% parameterized ClickHouse SQL', async () => {
    const parsed = TelemetryQueryParser.parse('level=error route=/product/* productId=sku-42 event=*err* duration>150ms | count, p95(duration) by route, data.tier | limit 25');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const filterSql = TelemetryQueryCompiler.compileFilterToClickHouse(parsed.query.filter, 'qf');
    // Exact attr equality uses direct attrs_str[k] = v (Bloom Filter friendly)
    expect(filterSql.sql).toContain('attrs_str[{qf_2:String}] = {qf_3:String}');
    expect(filterSql.params.qf_2).toBe('productId');
    expect(filterSql.params.qf_3).toBe('sku-42');
    // Prefix & contains wildcards use parameterized startsWith / positionCaseInsensitiveUTF8
    expect(filterSql.sql).toContain('startsWith(lowerUTF8(route)');
    expect(filterSql.sql).toContain('positionCaseInsensitiveUTF8(name');
    expect(filterSql.sql).toContain('duration_ms >');
    // Injection attempt stays strictly inside bound parameters
    const inj = TelemetryQueryParser.parse('productId="foo\'; DROP TABLE telemetry_events;--"');
    expect(inj.ok).toBe(true);
    if (inj.ok) {
      const injSql = TelemetryQueryCompiler.compileFilterToClickHouse(inj.query.filter, 'inj');
      expect(injSql.sql).not.toContain('DROP TABLE');
      expect(Object.values(injSql.params).some((v) => v.includes('DROP TABLE'))).toBe(true);
    }

    const plan = TelemetryQueryCompiler.compileAggregateToClickHouse(parsed.query, 'WHERE project_id = {project_id:String}', { project_id: 'shop' });
    expect(plan.kind).toBe('table');
    expect(plan.sql).toContain('GROUP BY _g0, _g1');
    expect(plan.sql).toContain('quantileTDigest(0.95)(duration_ms)');
    expect(plan.sql).toContain('LIMIT 25');

    // ClickHouseTelemetryStore.aggregate maps aliases back to friendly column keys
    const ch = new ClickHouseTelemetryStore({
      url: 'http://clickhouse.internal:8123',
      fetchImpl: (_url, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        if (body.includes('SELECT count() AS c')) {
          return Promise.resolve(new Response('{"c":12}\n', { status: 200 }));
        }
        if (body.includes('GROUP BY _g0')) {
          return Promise.resolve(new Response('{"_g0":"/product/:id","_g1":"pro","_m0":"12","_m1":"184.5"}\n', { status: 200 }));
        }
        return Promise.resolve(new Response('', { status: 200 }));
      },
    });
    const res = await ch.aggregate({
      projectId: 'shop',
      q: 'level=error | count, p95(duration) by route, data.tier',
    });
    expect(res.kind).toBe('table');
    expect(res.totalEvents).toBe(12);
    expect(res.rows).toEqual([{ route: '/product/:id', 'data.tier': 'pro', count: 12, p95_duration: 184.5 }]);
  });

  it('serves ?q= query/pipeline and /aggregate over HTTP and returns 400 INVALID_QUERY on bad syntax', async () => {
    const secret = 'query-http-integration-secret';
    const store = await seedShopStore();
    const server = await TelemetryNodeIngestServer.start({ store, secret, host: '127.0.0.1', port: 0, flushIntervalMs: 0 });
    try {
      const ingestUrl = `http://127.0.0.1:${server.port}`;
      const reader = new HttpTelemetryReader({ ingestUrl, secret });
      const sink = new HttpTelemetrySink({ ingestUrl, secret });
      await sink.flush();

      const aggRes = await handleHostTelemetry(
        new Request('https://shop.mosetta.org/__mosetta__/telemetry/aggregate?q=' + encodeURIComponent('level=error | count by tile')),
        'shop',
        reader,
      );
      expect(aggRes.status).toBe(200);
      const aggBody = await aggRes.json() as { kind: string; rows: Array<{ tile: string; count: number }> };
      expect(aggBody.kind).toBe('table');
      expect(aggBody.rows.length).toBe(2);

      const qRes = await handleHostTelemetry(
        new Request('https://shop.mosetta.org/__mosetta__/telemetry/query?q=' + encodeURIComponent('route=/product/* productId=sku-red-*')),
        'shop',
        reader,
      );
      expect(qRes.status).toBe(200);
      const qBody = await qRes.json() as { total: number };
      expect(qBody.total).toBe(2);

      const badRes = await handleHostTelemetry(
        new Request('https://shop.mosetta.org/__mosetta__/telemetry/aggregate?q=' + encodeURIComponent('level=error | unknownfn by route')),
        'shop',
        reader,
      );
      expect(badRes.status).toBe(400);
      const badBody = await badRes.json() as { error: { code: string } };
      expect(badBody.error.code).toBe('INVALID_QUERY');
    } finally {
      await server.close();
    }
  });
});
