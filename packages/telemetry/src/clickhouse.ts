import {
  TelemetryQueryError,
  compileAggregateToClickHouse,
  compileFilterToClickHouse,
  extractFilterPart,
  parseTelemetryQuery,
  resolveQueryTimeBounds,
} from './query';
import { isValidAttrKey } from './sanitize';
import type {
  IAggregateQuery,
  IAggregateResult,
  IPipelineEdge,
  IPipelineQuery,
  IPipelineResult,
  IPipelineStageNode,
  ITelemetryAttrFilter,
  ITelemetryEvent,
  ITelemetryQuery,
  ITelemetryQueryResult,
  ITelemetryStore,
  TTelemetryKind,
  TTelemetryLevel,
  TTelemetryStage,
} from './types';

export interface IClickHouseConfig {
  readonly url: string;
  readonly database?: string;
  readonly username?: string;
  readonly password?: string;
  readonly retentionDays?: number;
  readonly rollupRetentionDays?: number;
  readonly fetchImpl?: typeof fetch;
  /** Use ClickHouse async_insert=1 for server-side micro-batching (default true). */
  readonly asyncInsert?: boolean;
  /** Compress INSERT payloads with gzip via Web CompressionStream when available (default true). */
  readonly gzip?: boolean;
}

/** DDL statements creating the unified telemetry table and rollup materialized view. */
export function clickhouseMigrations(options: { readonly retentionDays?: number; readonly rollupRetentionDays?: number } = {}): readonly string[] {
  const rawDays = Math.max(1, Math.trunc(options.retentionDays ?? 14));
  const rollupDays = Math.max(7, Math.trunc(options.rollupRetentionDays ?? 90));
  return [
    `CREATE TABLE IF NOT EXISTS telemetry_events (
      ts                DateTime64(3, 'UTC'),
      project_id        LowCardinality(String),
      trace_id          String,
      span_id           String,
      parent_span_id    String,
      visitor_hash      String,
      kind              LowCardinality(String),
      level             LowCardinality(String),
      name              LowCardinality(String),
      stage             LowCardinality(String),
      host              LowCardinality(String),
      route             LowCardinality(String),
      page_id           LowCardinality(String),
      path              String,
      tile_brand        LowCardinality(String),
      tile_name         LowCardinality(String),
      tile_version      LowCardinality(String),
      tile_side         LowCardinality(String),
      node_id           String,
      status_code       UInt16,
      duration_ms       Float32,
      error_fingerprint String,
      message           String,
      attrs_str         Map(LowCardinality(String), String),
      attrs_num         Map(LowCardinality(String), Float64),
      INDEX idx_trace     trace_id          TYPE bloom_filter(0.01) GRANULARITY 4,
      INDEX idx_err       error_fingerprint TYPE bloom_filter(0.01) GRANULARITY 4,
      INDEX idx_msg       message           TYPE tokenbf_v1(10240, 3, 0) GRANULARITY 4,
      INDEX idx_attr_keys mapKeys(attrs_str)   TYPE bloom_filter(0.01) GRANULARITY 4,
      INDEX idx_attr_vals mapValues(attrs_str) TYPE bloom_filter(0.01) GRANULARITY 4
    )
    ENGINE = MergeTree
    PARTITION BY toYYYYMMDD(ts)
    ORDER BY (project_id, name, route, ts, trace_id)
    TTL toDateTime(ts) + INTERVAL ${rawDays} DAY DELETE`,

    `CREATE TABLE IF NOT EXISTS telemetry_stage_rollups (
      bucket       DateTime('UTC'),
      project_id   LowCardinality(String),
      route        LowCardinality(String),
      name         LowCardinality(String),
      stage        LowCardinality(String),
      traces       AggregateFunction(uniq, String),
      visitors     AggregateFunction(uniq, String),
      events       AggregateFunction(count),
      errors       AggregateFunction(sum, UInt64),
      durations    AggregateFunction(quantilesTDigest(0.5, 0.95), Float32)
    )
    ENGINE = AggregatingMergeTree
    PARTITION BY toYYYYMM(bucket)
    ORDER BY (project_id, route, bucket, name, stage)
    TTL bucket + INTERVAL ${rollupDays} DAY DELETE`,

    `CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry_stage_rollups_mv
    TO telemetry_stage_rollups AS
    SELECT
      toStartOfMinute(ts) AS bucket,
      project_id,
      route,
      name,
      stage,
      uniqState(trace_id) AS traces,
      uniqState(visitor_hash) AS visitors,
      countState() AS events,
      sumState(toUInt64(kind = 'error' OR level = 'error' OR status_code >= 500)) AS errors,
      quantilesTDigestState(0.5, 0.95)(duration_ms) AS durations
    FROM telemetry_events
    GROUP BY bucket, project_id, route, name, stage`,
  ];
}

interface IClickHouseRow {
  readonly ts: string;
  readonly project_id: string;
  readonly trace_id: string;
  readonly span_id: string;
  readonly parent_span_id: string;
  readonly visitor_hash: string;
  readonly kind: string;
  readonly level: string;
  readonly name: string;
  readonly stage: string;
  readonly host: string;
  readonly route: string;
  readonly page_id: string;
  readonly path: string;
  readonly tile_brand: string;
  readonly tile_name: string;
  readonly tile_version: string;
  readonly tile_side: string;
  readonly node_id: string;
  readonly status_code: number;
  readonly duration_ms: number;
  readonly error_fingerprint: string;
  readonly message: string;
  readonly attrs_str?: Record<string, string>;
  readonly attrs_num?: Record<string, number | string>;
}

function toClickHouseRow(ev: ITelemetryEvent): Record<string, unknown> {
  const attrsStr: Record<string, string> = {};
  const attrsNum: Record<string, number> = {};
  for (const [k, v] of Object.entries(ev.attrs)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      attrsNum[k] = v;
    } else {
      attrsStr[k] = String(v);
    }
  }
  return {
    ts: ev.ts.replace('T', ' ').replace('Z', ''),
    project_id: ev.projectId,
    trace_id: ev.traceId,
    span_id: ev.spanId ?? '',
    parent_span_id: ev.parentSpanId ?? '',
    visitor_hash: ev.visitorHash,
    kind: ev.kind,
    level: ev.level,
    name: ev.name,
    stage: ev.stage,
    host: ev.host,
    route: ev.route,
    page_id: ev.pageId,
    path: ev.path,
    tile_brand: ev.tileBrand,
    tile_name: ev.tileName,
    tile_version: ev.tileVersion,
    tile_side: ev.tileSide,
    node_id: ev.nodeId,
    status_code: ev.statusCode,
    duration_ms: ev.durationMs,
    error_fingerprint: ev.errorFingerprint,
    message: ev.message,
    attrs_str: attrsStr,
    attrs_num: attrsNum,
  };
}

function fromClickHouseRow(row: IClickHouseRow): ITelemetryEvent {
  const attrs: Record<string, string | number | boolean | null> = {};
  if (row.attrs_str && typeof row.attrs_str === 'object') {
    for (const [k, v] of Object.entries(row.attrs_str)) {
      if (v === 'true') attrs[k] = true;
      else if (v === 'false') attrs[k] = false;
      else attrs[k] = String(v);
    }
  }
  if (row.attrs_num && typeof row.attrs_num === 'object') {
    for (const [k, v] of Object.entries(row.attrs_num)) {
      const n = Number(v);
      if (Number.isFinite(n)) attrs[k] = n;
    }
  }
  const isoTs = row.ts.includes('T') ? (row.ts.endsWith('Z') ? row.ts : `${row.ts}Z`) : `${row.ts.replace(' ', 'T')}Z`;
  return {
    ts: isoTs,
    projectId: row.project_id,
    traceId: row.trace_id,
    ...(row.span_id ? { spanId: row.span_id } : {}),
    ...(row.parent_span_id ? { parentSpanId: row.parent_span_id } : {}),
    visitorHash: row.visitor_hash,
    kind: (row.kind || 'event') as TTelemetryKind,
    level: (row.level || 'info') as TTelemetryLevel,
    name: row.name,
    stage: (row.stage || 'worker') as TTelemetryStage,
    host: row.host,
    route: row.route,
    pageId: row.page_id,
    path: row.path,
    tileBrand: row.tile_brand,
    tileName: row.tile_name,
    tileVersion: row.tile_version,
    tileSide: row.tile_side,
    nodeId: row.node_id,
    statusCode: Number(row.status_code ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
    errorFingerprint: row.error_fingerprint,
    message: row.message,
    attrs,
  };
}

async function gzipBytes(text: string): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function appendAttrFilters(
  where: string[],
  params: Record<string, string>,
  filters: readonly ITelemetryAttrFilter[] | undefined,
): void {
  if (!filters) return;
  let idx = 0;
  for (const filter of filters) {
    if (!isValidAttrKey(filter.key)) continue;
    const keyParam = `ak_${idx}`;
    const valParam = `av_${idx}`;
    const num = filter.value.trim() !== '' ? Number(filter.value) : NaN;
    if (Number.isFinite(num)) {
      const numParam = `an_${idx}`;
      where.push(`(attrs_str[{${keyParam}:String}] = {${valParam}:String} OR (mapContains(attrs_num, {${keyParam}:String}) AND attrs_num[{${keyParam}:String}] = {${numParam}:Float64}))`);
      params[numParam] = String(num);
    } else {
      where.push(`attrs_str[{${keyParam}:String}] = {${valParam}:String}`);
    }
    params[keyParam] = filter.key;
    params[valParam] = filter.value;
    idx++;
  }
}

function buildWhereClause(q: {
  readonly projectId: string;
  readonly from?: string;
  readonly to?: string;
  readonly q?: string;
  readonly traceId?: string;
  readonly route?: string;
  readonly name?: string;
  readonly stage?: string;
  readonly kind?: string;
  readonly level?: string;
  readonly tileName?: string;
  readonly errorFingerprint?: string;
  readonly search?: string;
  readonly attrFilters?: readonly ITelemetryAttrFilter[];
}): { readonly sql: string; readonly params: Record<string, string> } {
  const where: string[] = [];
  const params: Record<string, string> = {};

  if (q.projectId) {
    where.push('project_id = {project_id:String}');
    params.project_id = q.projectId;
  }
  let parsedQuery = null;
  if (q.q && q.q.trim()) {
    const parsed = parseTelemetryQuery(extractFilterPart(q.q));
    if (!parsed.ok) throw new TelemetryQueryError(parsed.error, parsed.offset);
    parsedQuery = parsed.query;
  }
  const timeBounds = resolveQueryTimeBounds(parsedQuery, { from: q.from, to: q.to });
  if (timeBounds.from) {
    where.push('ts >= parseDateTime64BestEffort({from_ts:String}, 3, \'UTC\')');
    params.from_ts = timeBounds.from;
  }
  if (timeBounds.to) {
    where.push('ts <= parseDateTime64BestEffort({to_ts:String}, 3, \'UTC\')');
    params.to_ts = timeBounds.to;
  }
  if (parsedQuery?.filter) {
    const compiled = compileFilterToClickHouse(parsedQuery.filter, 'qf');
    if (compiled.sql) {
      where.push(compiled.sql);
      Object.assign(params, compiled.params);
    }
  }
  if (q.traceId) {
    where.push('trace_id = {trace_id:String}');
    params.trace_id = q.traceId;
  }
  if (q.route) {
    where.push('route = {route:String}');
    params.route = q.route;
  }
  if (q.name) {
    where.push('name = {name:String}');
    params.name = q.name;
  }
  if (q.stage) {
    where.push('stage = {stage:String}');
    params.stage = q.stage;
  }
  if (q.kind) {
    where.push('kind = {kind:String}');
    params.kind = q.kind;
  }
  if (q.level) {
    where.push('level = {level:String}');
    params.level = q.level;
  }
  if (q.tileName) {
    where.push('tile_name = {tile_name:String}');
    params.tile_name = q.tileName;
  }
  if (q.errorFingerprint) {
    where.push('error_fingerprint = {error_fp:String}');
    params.error_fp = q.errorFingerprint;
  }
  if (q.search && q.search.trim()) {
    where.push('(positionCaseInsensitiveUTF8(message, {search:String}) > 0 OR positionCaseInsensitiveUTF8(path, {search:String}) > 0 OR positionCaseInsensitiveUTF8(route, {search:String}) > 0 OR arrayExists(v -> positionCaseInsensitiveUTF8(v, {search:String}) > 0, mapValues(attrs_str)))');
    params.search = q.search.trim();
  }
  appendAttrFilters(where, params, q.attrFilters);

  return {
    sql: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
    params,
  };
}

/**
 * Zero-dependency ClickHouse HTTP telemetry store compatible with Node 22, workerd,
 * supabase/edge-runtime, and Cloudflare Workers.
 */
export class ClickHouseTelemetryStore implements ITelemetryStore {
  private readonly baseUrl: string;

  private readonly database: string;

  private readonly username?: string;

  private readonly password?: string;

  private readonly retentionDays: number;

  private readonly rollupRetentionDays: number;

  private readonly fetchImpl: typeof fetch;

  private readonly asyncInsert: boolean;

  private readonly gzip: boolean;

  private migrated = false;

  constructor(config: IClickHouseConfig) {
    this.baseUrl = config.url.replace(/\/+$/, '');
    this.database = config.database ?? 'default';
    this.username = config.username;
    this.password = config.password;
    this.retentionDays = config.retentionDays ?? 14;
    this.rollupRetentionDays = config.rollupRetentionDays ?? 90;
    this.fetchImpl = (config.fetchImpl ?? fetch).bind(globalThis);
    this.asyncInsert = config.asyncInsert ?? true;
    this.gzip = config.gzip ?? true;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.username) h['X-ClickHouse-User'] = this.username;
    if (this.password) h['X-ClickHouse-Key'] = this.password;
    return h;
  }

  private buildUrl(queryParams: Record<string, string>, databaseOverride?: string): string {
    const url = new URL(`${this.baseUrl}/`);
    url.searchParams.set('database', databaseOverride ?? this.database);
    for (const [k, v] of Object.entries(queryParams)) {
      url.searchParams.set(k, v);
    }
    return url.toString();
  }

  private async execText(sql: string, params: Record<string, string> = {}, body?: string | Uint8Array, extraHeaders: Record<string, string> = {}, extraQuery: Record<string, string> = {}, databaseOverride?: string): Promise<string> {
    const queryParams: Record<string, string> = { ...extraQuery };
    for (const [k, v] of Object.entries(params)) {
      queryParams[`param_${k}`] = v;
    }
    if (body !== undefined) {
      queryParams.query = sql;
    }
    const response = await this.fetchImpl(this.buildUrl(queryParams, databaseOverride), {
      method: 'POST',
      headers: this.headers(extraHeaders),
      body: body !== undefined ? (body as BodyInit) : sql,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`ClickHouse HTTP ${response.status}: ${text.slice(0, 400)}`);
    }
    return text;
  }

  private async queryJson<T>(sql: string, params: Record<string, string> = {}): Promise<T[]> {
    const raw = await this.execText(`${sql} FORMAT JSONEachRow`, params);
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    return lines.map((line) => JSON.parse(line) as T);
  }

  /** Apply idempotent schema migrations (database + MergeTree + Bloom indexes + Rollup MV). */
  async migrate(): Promise<void> {
    if (this.migrated) return;
    if (this.database !== 'default' && /^[a-zA-Z0-9_]+$/.test(this.database)) {
      await this.execText(`CREATE DATABASE IF NOT EXISTS ${this.database}`, {}, undefined, {}, {}, 'default');
    }
    for (const ddl of clickhouseMigrations({ retentionDays: this.retentionDays, rollupRetentionDays: this.rollupRetentionDays })) {
      await this.execText(ddl);
    }
    this.migrated = true;
  }

  async writeBatch(events: readonly ITelemetryEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.migrate();
    const ndjson = events.map((ev) => JSON.stringify(toClickHouseRow(ev))).join('\n');
    const compressed = this.gzip ? await gzipBytes(ndjson) : null;
    const extraQuery: Record<string, string> = this.asyncInsert
      ? { async_insert: '1', wait_for_async_insert: '0' }
      : {};
    await this.execText(
      'INSERT INTO telemetry_events FORMAT JSONEachRow',
      {},
      compressed ?? ndjson,
      compressed ? { 'Content-Encoding': 'gzip', 'Content-Type': 'application/x-ndjson' } : { 'Content-Type': 'application/x-ndjson' },
      extraQuery,
    );
  }

  async query(q: ITelemetryQuery): Promise<ITelemetryQueryResult> {
    await this.migrate();
    const limit = Math.max(1, Math.min(500, q.limit ?? 100));
    const offset = Math.max(0, q.offset ?? 0);
    const { sql: whereSql, params } = buildWhereClause(q);

    const [rows, counts] = await Promise.all([
      this.queryJson<IClickHouseRow>(
        `SELECT ts, project_id, trace_id, span_id, parent_span_id, visitor_hash, kind, level, name, stage, host, route, page_id, path, tile_brand, tile_name, tile_version, tile_side, node_id, status_code, duration_ms, error_fingerprint, message, attrs_str, attrs_num
         FROM telemetry_events
         ${whereSql}
         ORDER BY ts DESC
         LIMIT ${limit} OFFSET ${offset}`,
        params,
      ),
      this.queryJson<{ readonly c: string | number }>(
        `SELECT count() AS c FROM telemetry_events ${whereSql}`,
        params,
      ),
    ]);

    const total = Number(counts[0]?.c ?? rows.length);
    return {
      events: rows.map(fromClickHouseRow),
      total,
      hasMore: offset + rows.length < total,
    };
  }

  async pipeline(q: IPipelineQuery): Promise<IPipelineResult> {
    await this.migrate();
    const { sql: whereSql, params } = buildWhereClause(q);

    const [summaryRows, stageRows, edgeRows, routeRows] = await Promise.all([
      this.queryJson<{ readonly root_traces: string | number; readonly root_visitors: string | number; readonly total_events: string | number; readonly total_errors: string | number }>(
        `SELECT
           uniqExact(trace_id) AS root_traces,
           uniqExact(visitor_hash) AS root_visitors,
           count() AS total_events,
           countIf(kind = 'error' OR level = 'error' OR status_code >= 500) AS total_errors
         FROM telemetry_events
         ${whereSql}`,
        params,
      ),
      this.queryJson<{
        readonly name: string;
        readonly stage: string;
        readonly traces: string | number;
        readonly visitors: string | number;
        readonly events: string | number;
        readonly errors: string | number;
        readonly p50_ms: string | number;
        readonly p95_ms: string | number;
      }>(
        `SELECT
           name,
           any(stage) AS stage,
           uniqExact(trace_id) AS traces,
           uniqExact(visitor_hash) AS visitors,
           count() AS events,
           countIf(kind = 'error' OR level = 'error' OR status_code >= 500) AS errors,
           quantileTDigest(0.5)(duration_ms) AS p50_ms,
           quantileTDigest(0.95)(duration_ms) AS p95_ms
         FROM telemetry_events
         ${whereSql}
         GROUP BY name
         ORDER BY traces DESC
         LIMIT 64`,
        params,
      ),
      this.queryJson<{ readonly from_name: string; readonly to_name: string; readonly traces: string | number; readonly errors: string | number }>(
        `SELECT
           from_name,
           to_name,
           uniqExact(trace_id) AS traces,
           sum(is_err) AS errors
         FROM (
           SELECT
             trace_id,
             arrayJoin(arrayZip(arrayPopBack(names), arrayPopFront(names), arrayPopFront(errs))) AS pair,
             pair.1 AS from_name,
             pair.2 AS to_name,
             pair.3 AS is_err
           FROM (
             SELECT
               trace_id,
               arrayCompact(groupArray(name)) AS names,
               groupArray(toUInt8(kind = 'error' OR level = 'error')) AS errs
             FROM (
               SELECT trace_id, name, kind, level, ts, stage
               FROM telemetry_events
               ${whereSql}
               ORDER BY trace_id, ts ASC, multiIf(name = 'request.start', 0, stage = 'gate', 1, stage = 'route', 2, stage = 'ssr', 3, stage = 'action', 4, stage = 'worker', 5, name = 'request.end' OR endsWith(name, '.end') OR endsWith(name, '.finish') OR name = 'response.sent', 6, 7) ASC
             )
             GROUP BY trace_id
             HAVING length(names) >= 2
           )
         )
         WHERE from_name != to_name
         GROUP BY from_name, to_name
         ORDER BY traces DESC
         LIMIT 64`,
        params,
      ),
      this.queryJson<{ readonly route: string }>(
        `SELECT DISTINCT route FROM telemetry_events ${whereSql ? `${whereSql} AND route != ''` : 'WHERE route != \'\''} ORDER BY route LIMIT 100`,
        params,
      ),
    ]);

    const summary = summaryRows[0];
    const rootTraces = Number(summary?.root_traces ?? 0);
    const rootVisitors = Number(summary?.root_visitors ?? 0);
    const totalEvents = Number(summary?.total_events ?? 0);
    const totalErrors = Number(summary?.total_errors ?? 0);

    const nodes: IPipelineStageNode[] = stageRows.map((row) => {
      const traces = Number(row.traces ?? 0);
      return {
        name: row.name,
        stage: (row.stage || 'worker') as TTelemetryStage,
        traces,
        visitors: Number(row.visitors ?? 0),
        events: Number(row.events ?? 0),
        errors: Number(row.errors ?? 0),
        p50Ms: Math.round(Number(row.p50_ms ?? 0) * 100) / 100,
        p95Ms: Math.round(Number(row.p95_ms ?? 0) * 100) / 100,
        shareOfRoot: rootTraces > 0 ? Math.round((traces / rootTraces) * 1000) / 10 : 0,
      };
    });

    const edges: IPipelineEdge[] = edgeRows.map((row) => ({
      from: row.from_name,
      to: row.to_name,
      traces: Number(row.traces ?? 0),
      errors: Number(row.errors ?? 0),
    }));

    return {
      rootTraces,
      rootVisitors,
      totalEvents,
      totalErrors,
      routes: routeRows.map((r) => r.route),
      nodes,
      edges,
    };
  }

  async aggregate(q: IAggregateQuery): Promise<IAggregateResult> {
    await this.migrate();
    const parsed = parseTelemetryQuery(q.q);
    if (!parsed.ok) throw new TelemetryQueryError(parsed.error, parsed.offset);

    const { sql: whereSql, params: baseParams } = buildWhereClause({
      projectId: q.projectId,
      from: q.from,
      to: q.to,
      q: q.q,
    });
    const plan = compileAggregateToClickHouse(parsed.query, whereSql, baseParams);
    const [rawRows, countRows] = await Promise.all([
      this.queryJson<Record<string, unknown>>(plan.sql, plan.params),
      this.queryJson<{ readonly c: string | number }>(plan.countSql, plan.params),
    ]);

    const metricKeys = new Set(plan.columns.filter((c) => c.role === 'metric').map((c) => c.key));
    const rows: Array<Record<string, string | number>> = rawRows.map((rawRow) => {
      const out: Record<string, string | number> = {};
      for (const [sqlAlias, colKey] of plan.sqlAliasToColumnKey.entries()) {
        const val = rawRow[sqlAlias];
        if (metricKeys.has(colKey)) {
          const num = Number(val ?? 0);
          out[colKey] = Number.isFinite(num) ? num : 0;
        } else {
          out[colKey] = typeof val === 'string' ? val : typeof val === 'number' || typeof val === 'boolean' ? String(val) : '';
        }
      }
      return out;
    });

    return {
      kind: plan.kind,
      columns: plan.columns,
      rows,
      totalEvents: Number(countRows[0]?.c ?? 0),
      query: parsed.query.raw,
    };
  }
}
