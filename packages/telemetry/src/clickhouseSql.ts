import { buildClickHouseMigrations } from './clickhouseMigrations';
import type { IClickHouseMigrationsOptions } from './clickhouseMigrations';
import { TelemetryQueryError } from './errors';
import { TelemetryQueryCompiler } from './queryCompiler';
import { TelemetryQueryParser } from './queryParser';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import type { IClickHouseSqlFragment, IParsedTelemetryQuery } from './queryTypes';
import { TelemetrySanitizer } from './sanitize';
import type { ITelemetryAttrFilter } from './types';

export type { IClickHouseMigrationsOptions } from './clickhouseMigrations';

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
    return buildClickHouseMigrations(options);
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
    return `SELECT ts, project_id, trace_id, span_id, parent_span_id, visitor_hash, kind, level, name, stage, host, route, page_id, path, tile_brand, tile_name, tile_version, tile_side, node_id, status_code, duration_ms, error_fingerprint, message, attrs_str, attrs_num, toString(stack_hash) AS stack_hash
         FROM telemetry_events
         ${whereSql}
         ORDER BY ts DESC
         LIMIT ${limit} OFFSET ${offset}`;
  }

  static selectSymbolicatedSql(): string {
    return `SELECT toString(stack_hash) AS stack_hash, resolved_stack, top_file, top_line, top_col, top_function, status, symbolicated_at
         FROM telemetry_symbolicated_stacks FINAL
         WHERE project_id = {project_id:String} AND stack_hash IN ({hashes:Array(UInt64)})`;
  }

  static selectUnsymbolicatedSql(limit: number): string {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    return `SELECT
           e.project_id AS project_id,
           toString(e.stack_hash) AS stack_hash,
           any(e.tile_brand) AS tile_brand,
           any(e.tile_name) AS tile_name,
           any(e.tile_version) AS tile_version,
           any(e.tile_side) AS tile_side,
           any(e.attrs_str['stack']) AS raw_stack
         FROM telemetry_events AS e
         LEFT ANTI JOIN (SELECT project_id, stack_hash FROM telemetry_symbolicated_stacks FINAL) AS s
           ON e.project_id = s.project_id AND e.stack_hash = s.stack_hash
         WHERE e.attrs_str['stack'] != ''
         GROUP BY e.project_id, e.stack_hash
         LIMIT ${safeLimit}`;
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
               groupArray(name) AS names,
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
