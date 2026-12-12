import { describe, expect, it } from 'vitest';
import { ClickHouseTelemetryStore } from '../src/clickhouse';
import { INGEST_SECRET_HEADER, TelemetryIngestController } from '../src/ingest';
import { MemoryTelemetryStore } from '../src/memory';
import { TelemetryQueryEngine, TelemetryQueryParser } from '../src/query';
import type { ITelemetryMqlBatchItem, TTelemetryMqlBatchEntry } from '../src/query';
import { HttpTelemetryReader } from '../src/remoteSink';
import { TelemetrySanitizer } from '../src/sanitize';
import type { ITelemetryEvent, ITelemetryEventInput } from '../src/types';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Math.floor(Date.now() / MIN) * MIN;
const PROJECT = 'mql-shop';
const iso = (ms: number): string => new Date(ms).toISOString();
const funnel = '| funnel (event=open) -> (event=finish OR event=success) by attrs.variant';
const current = { from: iso(NOW - 60 * MIN), to: iso(NOW) };

function event(minutesAgo: number, input: Partial<ITelemetryEventInput>): ITelemetryEvent {
  const timestamp = NOW - minutesAgo * MIN;
  return TelemetrySanitizer.normalizeEvent({
    name: 'open', projectId: PROJECT, route: '/checkout', stage: 'client', traceId: 'trace-1',
    visitorHash: 'visitor-1', attrs: { variant: 'A' }, statusCode: 200, durationMs: 100,
    ts: iso(timestamp), ...input,
  }, {}, timestamp)!;
}

const fixtures = [
  event(55, {}),
  event(54, { name: 'finish', statusCode: 500, durationMs: 900 }),
  event(53, { name: 'finish', visitorHash: 'visitor-2', durationMs: 80 }),
  event(52, { visitorHash: 'visitor-2', durationMs: 50 }),
  event(52, { name: 'finish', visitorHash: 'visitor-2', durationMs: 50 }),
  event(51, { visitorHash: 'visitor-3', attrs: { variant: 'B' }, durationMs: 100 }),
  event(50, { name: 'success', visitorHash: 'visitor-3', projectId: 'other-shop' }),
  event(115, {}),
  event(108, { route: '/other' }),
  event(107, { route: '/other' }),
  event(106, { route: '/other' }),
  event(20 * 24 * 60, {}),
];

const queries: readonly ITelemetryMqlBatchItem[] = [
  { id: 'compare', q: '| count by route | limit 1 | compare prev', ...current },
  { id: 'funnel', q: funnel, ...current },
  { id: 'metrics', q: '| error_rate, p99(duration), uniq(visitorHash), count_if((event=open AND attrs.variant=A) OR status>=500)', ...current },
  { id: 'timeseries', q: '| count by time(5m) | compare 24h', ...current },
  { id: 'trends', q: '| count, visitors, traces, errors, error_rate by route', from: iso(NOW - 30 * DAY), to: iso(NOW) },
  { id: 'raw-expired', q: 'traceId=trace-1 | limit 10', from: iso(NOW - 30 * DAY), to: iso(NOW) },
  { id: 'absent-attributes', q: '| count_if(attrs.absent=""), count_if(attrs.absent!=""), count_if(attrs.variant=A*)', ...current },
  { id: 'empty-funnel', q: 'route=/missing | funnel (event=open) -> (event=finish)', ...current },
];

function dataset(entry: TTelemetryMqlBatchEntry) {
  expect(entry).toHaveProperty('dataset');
  if ('error' in entry) throw new Error(JSON.stringify(entry.error));
  return entry.dataset;
}

describe('MQL v2 engine', () => {
  it('validates full batch shape, funnel steps and nested filters', () => {
    expect(TelemetryQueryEngine.parseBatch({ q: '' })).toEqual({ single: true, queries: [{ id: 'query', q: '' }] });
    expect(() => TelemetryQueryEngine.parseBatch({ q: '', queries: [] })).toThrow('"q" or "queries"');
    expect(() => TelemetryQueryEngine.parseBatch({ queries: [{ id: 'x', q: '' }, { id: 'x', q: '' }] })).toThrow('unique');
    expect(() => TelemetryQueryEngine.parseBatch({ queries: Array.from({ length: 13 }, (_, index) => ({ id: String(index), q: '' })) })).toThrow('12');
    expect(TelemetryQueryParser.parse('| funnel (event=open)')).toMatchObject({ ok: false });
    expect(TelemetryQueryParser.parse(`| funnel ${Array.from({ length: 7 }, () => '(event=open)').join(' -> ')}`)).toMatchObject({ ok: false });
    expect(TelemetryQueryParser.parse('| funnel (event=open) -> (last=1h)')).toMatchObject({ ok: false });
    expect(TelemetryQueryParser.parse('| count | compare 3d')).toMatchObject({ ok: false });
    expect(TelemetryQueryParser.parse('| count by route,pageId,brand,tile,version,nodeId | compare prev')).toMatchObject({ ok: true });
    expect(TelemetryQueryParser.parse('| count_if(event=open), count_if(status>=500)')).toMatchObject({ ok: true });
  });

  it('matches previous groups outside the previous top N and evaluates strict grouped funnels and metrics', async () => {
    const store = new MemoryTelemetryStore();
    await store.writeBatch(fixtures);
    const result = await TelemetryQueryEngine.runBatch(store, { projectId: PROJECT, queries, nowMs: NOW });
    const [compare, funnelResult, metrics, timeseries, trends, expired, absentAttributes, emptyFunnel] = result.results.map(dataset);
    expect(compare.rows).toEqual([{ route: '/checkout', count: 6, prev: { count: 1 }, delta: { count: 5 }, deltaPct: { count: 500 } }]);
    expect(funnelResult.rows).toEqual([
      { 'data.variant': 'A', step: 1, label: 'event=open', count: 2, conversionFromFirstPct: 100, conversionFromPreviousPct: 100 },
      { 'data.variant': 'A', step: 2, label: 'event=finish OR event=success', count: 1, conversionFromFirstPct: 50, conversionFromPreviousPct: 50 },
      { 'data.variant': 'B', step: 1, label: 'event=open', count: 1, conversionFromFirstPct: 100, conversionFromPreviousPct: 100 },
      { 'data.variant': 'B', step: 2, label: 'event=finish OR event=success', count: 0, conversionFromFirstPct: 0, conversionFromPreviousPct: 0 },
    ]);
    expect(metrics.rows).toEqual([{ error_rate: 100 / 6, p99_duration: 900, uniq_visitor: 3, count_if: 3 }]);
    expect(timeseries.kind).toBe('timeseries');
    expect(timeseries.rows[0]).toMatchObject({ prev: { count: null }, deltaPct: { count: null } });
    expect(trends.meta.source).toBe('rollup');
    expect(trends.totalEvents).toBe(11);
    expect(expired).toMatchObject({ kind: 'events', rows: [], meta: { source: 'unavailable', warnings: [expect.stringContaining('Full detail')] } });
    expect(absentAttributes.rows).toEqual([{ count_if: 0, count_if_2: 6, count_if_3: 5 }]);
    expect(emptyFunnel.rows).toEqual([
      { step: 1, label: 'event=open', count: 0, conversionFromFirstPct: 0, conversionFromPreviousPct: 0 },
      { step: 2, label: 'event=finish', count: 0, conversionFromFirstPct: 0, conversionFromPreviousPct: 0 },
    ]);
  });

  it('uses one authenticated ingest request for all datasets and isolates invalid items', async () => {
    const service = new TelemetryIngestController({ store: new MemoryTelemetryStore(), secret: 'test-secret', flushIntervalMs: 0 });
    let remoteCalls = 0;
    const remote = new HttpTelemetryReader({
      ingestUrl: 'http://localhost',
      secret: 'test-secret',
      fetchImpl: (input, init) => {
        remoteCalls++;
        const request = new Request(input, init);
        expect(request.method).toBe('POST');
        expect(request.headers.get(INGEST_SECRET_HEADER)).toBe('test-secret');
        return service.handle(request);
      },
    });
    try {
      const unauthorized = await service.handle(new Request('http://localhost/v1/query', { method: 'POST' }));
      expect(unauthorized.status).toBe(401);
      const result = await TelemetryQueryEngine.runBatch(remote, {
        projectId: PROJECT, nowMs: NOW, queries: [
          { id: 'invalid', q: '| no-such-metric', ...current },
          { id: 'healthy', q: 'last=180d | count', ...current },
        ],
      });
      expect(remoteCalls).toBe(1);
      expect(result.results[0]).toMatchObject({ id: 'invalid', error: { code: 'INVALID_QUERY', offset: expect.any(Number) } });
      expect(result.results[1]).toMatchObject({
        id: 'healthy', dataset: { kind: 'kpi', rows: [{ count: 0 }], meta: { source: 'raw', ...current } },
      });
    } finally {
      await service.close();
    }
  });

  it('honors explicit and MQL date bounds, and reports query-specific retention limits', async () => {
    const store = new MemoryTelemetryStore();
    await store.writeBatch(fixtures);
    const result = await TelemetryQueryEngine.runBatch(store, {
      projectId: PROJECT, nowMs: NOW, queries: [
        { id: 'legacy-time', q: 'last=1h ts>=-10d | count' },
        { id: 'exact-ts', q: `ts=${iso(NOW - 55 * MIN)} | count` },
        { id: 'bounded-ts', q: `ts>${iso(NOW - 55 * MIN)} ts<${iso(NOW - 52 * MIN)} | count` },
        { id: 'invalid-from', q: '| count', from: 'an hour ago' },
        { id: 'reverse', q: '| count', from: current.to, to: current.from },
        { id: 'expired', q: 'last=181d | count' },
        { id: 'bucket', q: 'last=30d | count by time(10s)' },
        { id: 'dimension', q: 'last=30d | count by pageId' },
        { id: 'filter', q: 'last=30d NOT attrs.variant=A | count' },
        { id: 'old-window', q: 'route=/checkout | count by time(1m)', from: iso(NOW - 21 * DAY + 6000), to: iso(NOW - 19 * DAY + 6000) },
        { id: 'shift', q: '(ts>=-2h OR event=open) AND NOT message=hidden | count_if(ts<=-53m) | compare prev' },
      ],
    });
    expect(dataset(result.results[0])).toMatchObject({ rows: [{ count: 6 }], meta: { source: 'raw', ...current } });
    expect(dataset(result.results[1]).rows).toEqual([{ count: 1 }]);
    expect(dataset(result.results[2]).rows).toEqual([{ count: 2 }]);
    expect(result.results[3]).toMatchObject({ error: { code: 'INVALID_QUERY', message: expect.stringContaining('ISO') } });
    expect(result.results[4]).toMatchObject({ error: { code: 'INVALID_QUERY', message: expect.stringContaining('earlier') } });
    expect(dataset(result.results[5]).meta.warnings).toEqual([expect.stringContaining('180 days')]);
    expect(result.results.slice(6, 9).map((entry) => dataset(entry).meta.source)).toEqual(['unavailable', 'unavailable', 'unavailable']);
    expect(dataset(result.results[9])).toMatchObject({
      rows: [{ count: 1 }], meta: { source: 'rollup', warnings: [expect.stringContaining('complete one-minute')] },
    });
    expect(dataset(result.results[10]).rows).toEqual([{ count_if: 3, prev: { count_if: 1 }, delta: { count_if: 2 }, deltaPct: { count_if: 200 } }]);
  });

  it('keeps the existing query/aggregate reader compatible with basic MQL datasets', async () => {
    const store = new MemoryTelemetryStore();
    await store.writeBatch(fixtures);
    const reader = { query: store.query.bind(store), aggregate: store.aggregate.bind(store) };
    const result = await TelemetryQueryEngine.runBatch(reader, {
      projectId: PROJECT, nowMs: NOW, queries: [
        { id: 'events', q: 'has:traceId NOT (attrs.variant=B OR "never matched") event=open | limit 1', ...current },
        { id: 'count', q: '| count by route', ...current },
        { id: 'funnel', q: funnel, ...current },
      ],
    });
    expect(dataset(result.results[0])).toMatchObject({
      kind: 'events', hasMore: true, rows: [{ name: 'open', visitorHash: 'visitor-2' }],
    });
    expect(dataset(result.results[1]).rows).toEqual([{ route: '/checkout', count: 6 }]);
    expect(result.results[2]).toMatchObject({ id: 'funnel', error: { code: 'TELEMETRY_BACKEND_ERROR' } });
  });

  it('routes long aggregates to rollups and classifies ClickHouse limit failures without exposing SQL', async () => {
    const reads: { url: URL; sql: string }[] = [];
    const store = new ClickHouseTelemetryStore({
      url: 'http://clickhouse.internal',
      fetchImpl: (url, init) => {
        const sql = typeof init?.body === 'string' ? init.body : '';
        if (!sql.includes('FORMAT JSONEachRow')) return Promise.resolve(new Response(''));
        const parsed = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
        reads.push({ url: parsed, sql });
        const limited = parsed.searchParams.get('param_mql_0') === '/limited';
        return Promise.resolve(limited
          ? new Response('Code: 241. Private database detail (MEMORY_LIMIT_EXCEEDED)', { status: 500 })
          : new Response(sql.includes(' AS c ') ? '{"c":1}\n' : '{"_m0":1}\n'));
      },
    });
    await store.migrate();
    const result = await TelemetryQueryEngine.runBatch(store, {
      projectId: PROJECT, nowMs: NOW, queries: [
        { id: 'trend', q: 'last=30d | count' },
        { id: 'quota', q: 'route=/limited | count' },
        { id: 'truncated', q: 'last=30d | p99(duration)' },
      ],
    });
    expect(reads).toHaveLength(4);
    expect(reads.filter(({ sql }) => sql.includes('telemetry_stage_rollups'))).toHaveLength(2);
    for (const { url } of reads) {
      for (const key of ['max_execution_time', 'max_memory_usage', 'max_rows_to_read', 'max_bytes_before_external_group_by', 'max_bytes_before_external_sort']) {
        expect(Number(url.searchParams.get(key))).toBeGreaterThan(0);
      }
    }
    expect(result.results[1]).toMatchObject({ id: 'quota', error: { code: 'QUERY_LIMIT_EXCEEDED', message: expect.stringContaining('Narrow') } });
    expect(JSON.stringify(result)).not.toContain('Private database detail');
    expect(result.results[2]).toMatchObject({ id: 'truncated', dataset: { meta: { source: 'unavailable' } } });
  });

  it('compiles grouped funnel steps, long-window states and matched comparison buckets in ClickHouse', async () => {
    const reads: { url: URL; sql: string }[] = [];
    const store = new ClickHouseTelemetryStore({
      url: 'http://clickhouse.internal',
      fetchImpl: (url, init) => {
        const sql = typeof init?.body === 'string' ? init.body : '';
        if (!sql.includes('FORMAT JSONEachRow')) return Promise.resolve(new Response(''));
        const parsed = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
        reads.push({ url: parsed, sql });
        if (sql.includes('windowFunnel')) return Promise.resolve(new Response('{"_group":"A","_step1":2,"_step2":1}\n'));
        if (sql.includes(' AS c ')) return Promise.resolve(new Response('{"c":1}\n'));
        const timestamp = iso(NOW - 55 * MIN).replace('.000Z', 'Z');
        return Promise.resolve(new Response(`${JSON.stringify({ _bucket: timestamp, _g0: '/checkout', _m0: 1 })}\n`));
      },
    });
    await store.migrate();
    const result = await TelemetryQueryEngine.runBatch(store, {
      projectId: PROJECT, nowMs: NOW, queries: [
        { id: 'funnel', q: funnel, ...current },
        { id: 'trends', q: 'last=30d route=/checkout | p50(duration), p95(duration), error_rate, errors, traces, visitors by time(1d), route' },
        { id: 'compare', q: '| count by time(5m), route | compare 7d', ...current },
      ],
    });
    const funnelSql = reads.find(({ sql }) => sql.includes('windowFunnel'))!;
    expect(funnelSql.sql).toContain('\'strict_increase\'');
    expect(funnelSql.url.searchParams.get('param_fu_1')).toBe('open');
    const rollupSql = reads.find(({ sql }) => sql.includes('quantilesTDigestMerge'))!;
    expect(rollupSql.sql).toContain('telemetry_stage_rollups');
    expect(rollupSql.sql).toContain('uniqMerge(visitors)');
    expect(rollupSql.sql).toContain('sumMerge(errors)');
    const previousSql = reads.find(({ sql }) => sql.includes('HAVING has'))!;
    expect(previousSql.sql).toContain('addMilliseconds(ts');
    expect(previousSql.url.searchParams.get('param_mql_groups')).toContain('/checkout');
    expect(dataset(result.results[0]).rows[1]).toMatchObject({ count: 1, conversionFromPreviousPct: 50 });
    expect(dataset(result.results[2]).rows[0]).toMatchObject({ prev: { count: 1 } });
  });
});

const clickhouseUrl = process.env.MOSETTA_TEST_CLICKHOUSE_URL;

describe.skipIf(!clickhouseUrl)('MQL v2 parity with ClickHouse', () => {
  it('returns identical datasets from the compiler and dev memory evaluator', async () => {
    const origin = clickhouseUrl!;
    const database = `mql_v2_test_${crypto.randomUUID().replace(/-/g, '')}`;
    const failures: string[] = [];
    const store = new ClickHouseTelemetryStore({
      url: origin,
      database,
      asyncInsert: false,
      fetchImpl: async (url, init) => {
        const response = await fetch(url, init);
        if (!response.ok) failures.push(await response.clone().text());
        return response;
      },
    });
    const memory = new MemoryTelemetryStore();
    try {
      await store.writeBatch(fixtures);
      await memory.writeBatch(fixtures);
      const request = { projectId: PROJECT, queries, nowMs: NOW };
      const expected = await TelemetryQueryEngine.runBatch(memory, request);
      const actual = await TelemetryQueryEngine.runBatch(store, request);
      expect(failures).toEqual([]);
      expect(actual).toEqual(expected);
    } finally {
      const cleanup = await fetch(origin, { method: 'POST', body: `DROP DATABASE IF EXISTS ${database} SYNC` });
      expect(cleanup.ok).toBe(true);
    }
  }, 30_000);
});
