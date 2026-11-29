import { TelemetryQueryError } from './errors';
import { TelemetryQueryCompiler } from './queryCompiler';
import { TelemetryQueryParser } from './queryParser';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import type { IClickHouseSqlFragment, IParsedTelemetryQuery } from './queryTypes';
import { TelemetrySanitizer } from './sanitize';
import type { ITelemetryAttrFilter } from './types';

export interface IClickHouseMigrationsOptions {
  readonly retentionDays?: number;
  readonly rollupRetentionDays?: number;
  /** Optional ClickHouse cluster name for `ON CLUSTER <name>` DDL in multi-node setups. */
  readonly cluster?: string;
  /** When `true`, creates `ReplicatedMergeTree` / `ReplicatedAggregatingMergeTree` tables (requires ClickHouse Keeper). */
  readonly replicated?: boolean;
}

export interface IClickHouseWhereInput {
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
}

export interface IClickHousePipelineQueries {
  readonly summarySql: string;
  readonly stageSql: string;
  readonly edgeSql: string;
  readonly routeSql: string;
}

const EXACT_WHERE_COLS: ReadonlyArray<readonly [keyof IClickHouseWhereInput, string, string]> = [
  ['traceId', 'trace_id', 'trace_id'],
  ['route', 'route', 'route'],
  ['name', 'name', 'name'],
  ['stage', 'stage', 'stage'],
  ['kind', 'kind', 'kind'],
  ['level', 'level', 'level'],
  ['tileName', 'tile_name', 'tile_name'],
  ['errorFingerprint', 'error_fingerprint', 'error_fp'],
];

function appendAttrFilters(
  where: string[],
  params: Record<string, string>,
  filters: readonly ITelemetryAttrFilter[] | undefined,
): void {
  if (!filters) return;
  let idx = 0;
  for (const filter of filters) {
    if (!TelemetrySanitizer.isValidAttrKey(filter.key)) continue;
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

function resolveParsedFilter(q: IClickHouseWhereInput, preParsed?: IParsedTelemetryQuery | null): IParsedTelemetryQuery | null {
  if (preParsed !== undefined) return preParsed;
  if (!q.q || !q.q.trim()) return null;
  const parsed = TelemetryQueryParser.parse(TelemetryTimeRangeParser.extractFilterPart(q.q));
  if (!parsed.ok) throw new TelemetryQueryError(parsed.error, parsed.offset);
  return parsed.query;
}

/** Generates ClickHouse DDL migrations and parameterized SQL clauses for telemetry queries. */
export class ClickHouseSqlBuilder {
  static migrations(options: IClickHouseMigrationsOptions = {}): readonly string[] {
    const rawDays = Math.max(1, Math.trunc(options.retentionDays ?? 14));
    const rollupDays = Math.max(7, Math.trunc(options.rollupRetentionDays ?? 90));
    const clusterName = options.cluster?.trim() || '';
    if (clusterName && !/^[a-zA-Z0-9_]+$/.test(clusterName)) {
      throw new TelemetryQueryError(`Invalid ClickHouse cluster name: ${JSON.stringify(clusterName)}`, 0);
    }
    const onCluster = clusterName ? ` ON CLUSTER ${clusterName}` : '';
    const eventsEngine = options.replicated
      ? 'ReplicatedMergeTree(\'/clickhouse/tables/{shard}/telemetry_events\', \'{replica}\')'
      : 'MergeTree';
    const rollupsEngine = options.replicated
      ? 'ReplicatedAggregatingMergeTree(\'/clickhouse/tables/{shard}/telemetry_stage_rollups\', \'{replica}\')'
      : 'AggregatingMergeTree';
    return [
      `CREATE TABLE IF NOT EXISTS telemetry_events${onCluster} (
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
    ENGINE = ${eventsEngine}
    PARTITION BY toYYYYMMDD(ts)
    ORDER BY (project_id, name, route, ts, trace_id)
    TTL toDateTime(ts) + INTERVAL ${rawDays} DAY DELETE`,

      `CREATE TABLE IF NOT EXISTS telemetry_stage_rollups${onCluster} (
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
    ENGINE = ${rollupsEngine}
    PARTITION BY toYYYYMM(bucket)
    ORDER BY (project_id, route, bucket, name, stage)
    TTL bucket + INTERVAL ${rollupDays} DAY DELETE`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry_stage_rollups_mv${onCluster}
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

  static buildWhereClause(
    q: IClickHouseWhereInput,
    preParsed?: IParsedTelemetryQuery | null,
  ): IClickHouseSqlFragment {
    const where: string[] = [];
    const params: Record<string, string> = {};

    if (q.projectId) {
      where.push('project_id = {project_id:String}');
      params.project_id = q.projectId;
    }
    const parsedQuery = resolveParsedFilter(q, preParsed);
    const timeBounds = TelemetryTimeRangeParser.resolveQueryTimeBounds(parsedQuery, { from: q.from, to: q.to });
    if (timeBounds.from) {
      where.push('ts >= parseDateTime64BestEffort({from_ts:String}, 3, \'UTC\')');
      params.from_ts = timeBounds.from;
    }
    if (timeBounds.to) {
      where.push('ts <= parseDateTime64BestEffort({to_ts:String}, 3, \'UTC\')');
      params.to_ts = timeBounds.to;
    }
    if (parsedQuery?.filter) {
      const compiled = TelemetryQueryCompiler.compileFilterToClickHouse(parsedQuery.filter, 'qf');
      if (compiled.sql) {
        where.push(compiled.sql);
        Object.assign(params, compiled.params);
      }
    }
    for (const [prop, col, paramName] of EXACT_WHERE_COLS) {
      const value = q[prop];
      if (typeof value === 'string' && value) {
        where.push(`${col} = {${paramName}:String}`);
        params[paramName] = value;
      }
    }
    if (q.search && q.search.trim()) {
      where.push('(positionCaseInsensitiveUTF8(message, {search:String}) > 0 OR positionCaseInsensitiveUTF8(path, {search:String}) > 0 OR positionCaseInsensitiveUTF8(route, {search:String}) > 0 OR arrayExists(v -> positionCaseInsensitiveUTF8(v, {search:String}) > 0, mapValues(attrs_str)))');
      params.search = q.search.trim();
    }
    appendAttrFilters(where, params, q.attrFilters);

    return { sql: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '', params };
  }

  static selectEventsSql(whereSql: string, limit: number, offset: number): string {
    return `SELECT ts, project_id, trace_id, span_id, parent_span_id, visitor_hash, kind, level, name, stage, host, route, page_id, path, tile_brand, tile_name, tile_version, tile_side, node_id, status_code, duration_ms, error_fingerprint, message, attrs_str, attrs_num
         FROM telemetry_events
         ${whereSql}
         ORDER BY ts DESC
         LIMIT ${limit} OFFSET ${offset}`;
  }

  static pipelineQueries(whereSql: string): IClickHousePipelineQueries {
    const routeWhere = whereSql ? `${whereSql} AND route != ''` : 'WHERE route != \'\'';
    return {
      summarySql: `SELECT
           uniqExact(trace_id) AS root_traces,
           uniqExact(visitor_hash) AS root_visitors,
           count() AS total_events,
           countIf(kind = 'error' OR level = 'error' OR status_code >= 500) AS total_errors
         FROM telemetry_events
         ${whereSql}`,
      stageSql: `SELECT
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
      edgeSql: `SELECT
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
      routeSql: `SELECT DISTINCT route FROM telemetry_events ${routeWhere} ORDER BY route LIMIT 100`,
    };
  }
}
