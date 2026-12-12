import { TelemetryQueryError } from './errors';
import { TelemetrySanitizer } from './sanitize';
import type { IAggregateColumn, IAggregateResult } from './types';

export type TSystemQueryField
  = | 'level'
    | 'kind'
    | 'stage'
    | 'name'
    | 'route'
    | 'path'
    | 'host'
    | 'pageId'
    | 'traceId'
    | 'visitorHash'
    | 'tileName'
    | 'tileBrand'
    | 'tileVersion'
    | 'tileSide'
    | 'nodeId'
    | 'statusCode'
    | 'durationMs'
    | 'errorFingerprint'
    | 'message'
    | 'ts';

export type TQueryFieldRef
  = | { readonly kind: 'system'; readonly field: TSystemQueryField }
    | { readonly kind: 'attr'; readonly key: string };

export type TCompareOp = '=' | '!=' | '>' | '>=' | '<' | '<=';

export type TQueryTimeRange
  = | { readonly kind: 'relative'; readonly durationMs: number; readonly label: string }
    | { readonly kind: 'all' };

export type TFilterNode
  = | { readonly type: 'and'; readonly items: readonly TFilterNode[] }
    | { readonly type: 'or'; readonly items: readonly TFilterNode[] }
    | { readonly type: 'not'; readonly item: TFilterNode }
    | {
      readonly type: 'compare';
      readonly field: TQueryFieldRef;
      readonly op: TCompareOp;
      readonly value: string;
      readonly numericValue?: number;
      readonly timestampIso?: string;
      readonly timestampMs?: number;
    }
    | { readonly type: 'exists'; readonly field: TQueryFieldRef }
    | { readonly type: 'text'; readonly value: string };

export type TAggregateFn
  = | 'count' | 'traces' | 'visitors' | 'errors' | 'error_rate' | 'count_if' | 'uniq'
    | 'p50' | 'p95' | 'p99' | 'avg' | 'min' | 'max' | 'sum';

export interface IAggregateMetricSpec {
  readonly fn: TAggregateFn;
  readonly field?: TQueryFieldRef;
  readonly filter?: TFilterNode;
  readonly alias: string;
  readonly label: string;
  readonly unit: 'ms' | 'count' | 'percent';
}

export interface IAggregateSortSpec {
  readonly column: string;
  readonly dir: 'asc' | 'desc';
}

export interface IAggregateSpec {
  readonly metrics: readonly IAggregateMetricSpec[];
  readonly groupBy: readonly TQueryFieldRef[];
  readonly timeBucketSec?: number;
  readonly sortBy?: IAggregateSortSpec;
  readonly limit: number;
  readonly compare?: 'prev' | '24h' | '7d';
}

export interface IQueryFunnelStep {
  readonly filter: TFilterNode;
  readonly label: string;
}

export interface IQueryFunnelSpec {
  readonly steps: readonly IQueryFunnelStep[];
  readonly groupBy?: TQueryFieldRef;
}

export interface IParsedTelemetryQuery {
  readonly raw: string;
  readonly filter: TFilterNode | null;
  readonly aggregate: IAggregateSpec | null;
  readonly funnel?: IQueryFunnelSpec;
  readonly eventLimit?: number;
  readonly timeRange?: TQueryTimeRange;
  readonly hasTsFilter?: boolean;
}

export type TTelemetryQueryParseResult
  = | { readonly ok: true; readonly query: IParsedTelemetryQuery }
    | { readonly ok: false; readonly error: string; readonly offset: number };

export interface IQueryTimeWindowInfo {
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly isPinned: boolean;
  readonly isAll: boolean;
}

export interface IClickHouseSqlFragment {
  readonly sql: string;
  readonly params: Record<string, string>;
}

export interface IClickHouseAggregatePlan {
  readonly sql: string;
  readonly countSql: string;
  readonly params: Record<string, string>;
  readonly kind: IAggregateResult['kind'];
  readonly columns: readonly IAggregateColumn[];
  readonly sqlAliasToColumnKey: ReadonlyMap<string, string>;
}

export type TQueryTokenKind = 'word' | 'string' | 'op' | 'lparen' | 'rparen' | 'pipe' | 'comma' | 'minus' | 'arrow';

export interface IQueryToken {
  readonly kind: TQueryTokenKind;
  readonly value: string;
  readonly offset: number;
  readonly quoted?: boolean;
}

export const QUERY_MAX_LENGTH = 1024;
export const QUERY_MAX_GROUP_BY = 6;
export const QUERY_MAX_METRICS = 6;
export const QUERY_MAX_LIMIT = 200;
export const QUERY_DEFAULT_LIMIT = 50;

export const SYSTEM_ALIASES: Readonly<Record<string, TSystemQueryField>> = {
  level: 'level',
  kind: 'kind',
  stage: 'stage',
  event: 'name',
  name: 'name',
  route: 'route',
  path: 'path',
  host: 'host',
  page: 'pageId',
  pageid: 'pageId',
  page_id: 'pageId',
  trace: 'traceId',
  traceid: 'traceId',
  trace_id: 'traceId',
  visitor: 'visitorHash',
  visitorhash: 'visitorHash',
  visitor_hash: 'visitorHash',
  tile: 'tileName',
  tilename: 'tileName',
  tile_name: 'tileName',
  brand: 'tileBrand',
  tilebrand: 'tileBrand',
  tile_brand: 'tileBrand',
  version: 'tileVersion',
  tileversion: 'tileVersion',
  tile_version: 'tileVersion',
  side: 'tileSide',
  tileside: 'tileSide',
  tile_side: 'tileSide',
  node: 'nodeId',
  nodeid: 'nodeId',
  node_id: 'nodeId',
  status: 'statusCode',
  statuscode: 'statusCode',
  status_code: 'statusCode',
  duration: 'durationMs',
  durationms: 'durationMs',
  duration_ms: 'durationMs',
  error: 'errorFingerprint',
  fingerprint: 'errorFingerprint',
  errorfingerprint: 'errorFingerprint',
  error_fingerprint: 'errorFingerprint',
  msg: 'message',
  message: 'message',
  ts: 'ts',
  time: 'ts',
};

export const SYSTEM_CLICKHOUSE_COL: Readonly<Record<TSystemQueryField, string>> = {
  level: 'level',
  kind: 'kind',
  stage: 'stage',
  name: 'name',
  route: 'route',
  path: 'path',
  host: 'host',
  pageId: 'page_id',
  traceId: 'trace_id',
  visitorHash: 'visitor_hash',
  tileName: 'tile_name',
  tileBrand: 'tile_brand',
  tileVersion: 'tile_version',
  tileSide: 'tile_side',
  nodeId: 'node_id',
  statusCode: 'status_code',
  durationMs: 'duration_ms',
  errorFingerprint: 'error_fingerprint',
  message: 'message',
  ts: 'ts',
};

export const SYSTEM_DISPLAY_KEY: Readonly<Record<TSystemQueryField, string>> = {
  level: 'level',
  kind: 'kind',
  stage: 'stage',
  name: 'event',
  route: 'route',
  path: 'path',
  host: 'host',
  pageId: 'page',
  traceId: 'trace',
  visitorHash: 'visitor',
  tileName: 'tile',
  tileBrand: 'brand',
  tileVersion: 'version',
  tileSide: 'side',
  nodeId: 'node',
  statusCode: 'status',
  durationMs: 'duration',
  errorFingerprint: 'error',
  message: 'message',
  ts: 'ts',
};

export const NUMERIC_SYSTEM_FIELDS: ReadonlySet<TSystemQueryField> = new Set<TSystemQueryField>([
  'statusCode',
  'durationMs',
]);

export const TELEMETRY_QUERY_FIELDS: readonly string[] = [
  'last',
  'ts',
  'level',
  'event',
  'stage',
  'kind',
  'route',
  'path',
  'status',
  'duration',
  'tile',
  'brand',
  'version',
  'side',
  'trace',
  'visitor',
  'node',
  'error',
  'host',
  'page',
  'msg',
  'attrs.<key>',
  'data.<key>',
];

/** Resolves query field aliases, numeric flags, display names, and ClickHouse column names. */
export class TelemetryQueryFields {
  static isNumericSystemField(field: TQueryFieldRef): boolean {
    return field.kind === 'system' && NUMERIC_SYSTEM_FIELDS.has(field.field);
  }

  static fieldDisplayKey(field: TQueryFieldRef): string {
    return field.kind === 'system' ? SYSTEM_DISPLAY_KEY[field.field] : `data.${field.key}`;
  }

  static resolveQueryField(raw: string, offset: number): TQueryFieldRef {
    if (raw.startsWith('data.') || raw.startsWith('attr.') || raw.startsWith('attrs.')) {
      const key = raw.slice(raw.indexOf('.') + 1);
      if (!TelemetrySanitizer.isValidAttrKey(key)) {
        throw new TelemetryQueryError(`Invalid attribute key "${key}"`, offset);
      }
      return { kind: 'attr', key };
    }
    const alias = raw.toLowerCase();
    const sys = Object.hasOwn(SYSTEM_ALIASES, alias) ? SYSTEM_ALIASES[alias] : undefined;
    if (sys) return { kind: 'system', field: sys };
    if (TelemetrySanitizer.isValidAttrKey(raw)) return { kind: 'attr', key: raw };
    throw new TelemetryQueryError(`Invalid field name "${raw}"`, offset);
  }

  static clickhouseColumn(field: TSystemQueryField): string {
    return SYSTEM_CLICKHOUSE_COL[field];
  }
}
