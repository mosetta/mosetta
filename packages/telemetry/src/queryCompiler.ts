import { Errors } from '@mosetta/core';
import {
  NUMERIC_SYSTEM_FIELDS,
  QUERY_DEFAULT_LIMIT,
  QUERY_MAX_LIMIT,
  TelemetryQueryFields,
} from './queryTypes';
import type {
  IAggregateMetricSpec,
  IAggregateSpec,
  IClickHouseAggregatePlan,
  IClickHouseSqlFragment,
  IParsedTelemetryQuery,
  TFilterNode,
  TQueryFieldRef,
} from './queryTypes';
import type { IAggregateColumn, IAggregateResult } from './types';

type TParamFactory = (val: string) => string;

function escapeLikeLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function clickhouseFieldExpr(field: TQueryFieldRef, nextParam: TParamFactory): string {
  if (field.kind === 'system') return TelemetryQueryFields.clickhouseColumn(field.field);
  const k = nextParam(field.key);
  return `attrs_str[{${k}:String}]`;
}

function clickhouseNumericExpr(field: TQueryFieldRef, nextParam: TParamFactory): string {
  if (field.kind === 'system') return TelemetryQueryFields.clickhouseColumn(field.field);
  const k = nextParam(field.key);
  return `if(mapContains(attrs_num, {${k}:String}), attrs_num[{${k}:String}], toFloat64OrNull(attrs_str[{${k}:String}]))`;
}

function compileWildcardMatch(expr: string, val: string, nextParam: TParamFactory): string {
  const strippedLead = val.startsWith('*');
  const strippedTrail = val.endsWith('*');
  const inner = val.slice(strippedLead ? 1 : 0, strippedTrail ? val.length - 1 : val.length);
  if (inner.includes('*')) {
    const p = nextParam(val.split('*').map(escapeLikeLiteral).join('%'));
    return `ilike(${expr}, {${p}:String})`;
  }
  if (!strippedLead && strippedTrail) {
    return `startsWith(lowerUTF8(${expr}), {${nextParam(inner.toLowerCase())}:String})`;
  }
  if (strippedLead && !strippedTrail) {
    return `endsWith(lowerUTF8(${expr}), {${nextParam(inner.toLowerCase())}:String})`;
  }
  return `positionCaseInsensitiveUTF8(${expr}, {${nextParam(inner)}:String}) > 0`;
}

function compileStringCompare(
  node: Extract<TFilterNode, { readonly type: 'compare' }>,
  expr: string,
  nextParam: TParamFactory,
): string {
  if (!node.value.includes('*')) {
    const p = nextParam(node.value);
    if (node.field.kind === 'attr' && node.value.trim() !== '' && Number.isFinite(Number(node.value))) {
      const k = nextParam(node.field.key);
      const pn = nextParam(String(Number(node.value)));
      const eq = `(${expr} = {${p}:String} OR (mapContains(attrs_num, {${k}:String}) AND attrs_num[{${k}:String}] = {${pn}:Float64}))`;
      return node.op === '!=' ? `(NOT ${eq})` : eq;
    }
    return node.op === '!=' ? `${expr} != {${p}:String}` : `${expr} = {${p}:String}`;
  }
  const matchSql = compileWildcardMatch(expr, node.value, nextParam);
  return node.op === '!=' ? `(NOT (${matchSql}))` : matchSql;
}

function compileCompareNode(
  node: Extract<TFilterNode, { readonly type: 'compare' }>,
  nextParam: TParamFactory,
): string {
  if (node.timestampIso !== undefined && node.field.kind === 'system' && node.field.field === 'ts') {
    return `ts ${node.op} parseDateTime64BestEffort({${nextParam(node.timestampIso)}:String}, 3, 'UTC')`;
  }
  const isRangeOp = node.op === '>' || node.op === '>=' || node.op === '<' || node.op === '<=';
  if (node.numericValue !== undefined && (isRangeOp || TelemetryQueryFields.isNumericSystemField(node.field))) {
    const expr = clickhouseNumericExpr(node.field, nextParam);
    return `${expr} ${node.op} {${nextParam(String(node.numericValue))}:Float64}`;
  }
  return compileStringCompare(node, clickhouseFieldExpr(node.field, nextParam), nextParam);
}

function compileFilterNode(node: TFilterNode, nextParam: TParamFactory): string {
  switch (node.type) {
    case 'and':
      return `(${node.items.map((item) => compileFilterNode(item, nextParam)).join(' AND ')})`;
    case 'or':
      return `(${node.items.map((item) => compileFilterNode(item, nextParam)).join(' OR ')})`;
    case 'not':
      return `(NOT (${compileFilterNode(node.item, nextParam)}))`;
    case 'exists': {
      if (node.field.kind === 'attr') {
        const k = nextParam(node.field.key);
        return `((mapContains(attrs_str, {${k}:String}) AND attrs_str[{${k}:String}] != '') OR mapContains(attrs_num, {${k}:String}))`;
      }
      const col = TelemetryQueryFields.clickhouseColumn(node.field.field);
      return NUMERIC_SYSTEM_FIELDS.has(node.field.field) ? `${col} != 0` : `${col} != ''`;
    }
    case 'text': {
      const p = nextParam(node.value);
      return `(positionCaseInsensitiveUTF8(message, {${p}:String}) > 0 OR positionCaseInsensitiveUTF8(path, {${p}:String}) > 0 OR positionCaseInsensitiveUTF8(route, {${p}:String}) > 0 OR positionCaseInsensitiveUTF8(name, {${p}:String}) > 0 OR arrayExists(v -> positionCaseInsensitiveUTF8(v, {${p}:String}) > 0, mapValues(attrs_str)))`;
    }
    case 'compare':
      return compileCompareNode(node, nextParam);
    default:
      return Errors.assertNever(node, 'compileFilterNode');
  }
}

function compileMetricSql(metric: IAggregateMetricSpec, nextParam: TParamFactory): string {
  switch (metric.fn) {
    case 'count':
      return 'count()';
    case 'traces':
      return 'uniqExact(trace_id)';
    case 'visitors':
      return 'uniqExact(visitor_hash)';
    case 'errors':
      return 'countIf(kind = \'error\' OR level = \'error\' OR status_code >= 500)';
    case 'p50':
      return `round(quantileTDigest(0.5)(${clickhouseNumericExpr(metric.field!, nextParam)}), 2)`;
    case 'p95':
      return `round(quantileTDigest(0.95)(${clickhouseNumericExpr(metric.field!, nextParam)}), 2)`;
    case 'avg':
      return `round(avg(${clickhouseNumericExpr(metric.field!, nextParam)}), 2)`;
    case 'min':
      return `min(${clickhouseNumericExpr(metric.field!, nextParam)})`;
    case 'max':
      return `max(${clickhouseNumericExpr(metric.field!, nextParam)})`;
    case 'sum':
      return `round(sum(${clickhouseNumericExpr(metric.field!, nextParam)}), 2)`;
    default:
      return Errors.assertNever(metric.fn, 'compileMetricSql');
  }
}

/** Compiles parsed telemetry filter ASTs and aggregate specs into parameterized ClickHouse SQL. */
export class TelemetryQueryCompiler {
  static compileFilterToClickHouse(node: TFilterNode | null, paramPrefix = 'q'): IClickHouseSqlFragment {
    if (!node) return { sql: '', params: {} };
    const params: Record<string, string> = {};
    let seq = 0;
    const nextParam: TParamFactory = (val: string) => {
      const name = `${paramPrefix}_${seq++}`;
      params[name] = val;
      return name;
    };
    return { sql: compileFilterNode(node, nextParam), params };
  }

  static compileAggregateToClickHouse(
    parsed: IParsedTelemetryQuery,
    baseWhereSql: string,
    baseParams: Record<string, string>,
  ): IClickHouseAggregatePlan {
    const agg: IAggregateSpec = parsed.aggregate ?? {
      metrics: [{ fn: 'count', alias: 'count', label: 'count', unit: 'count' }],
      groupBy: [],
      limit: QUERY_DEFAULT_LIMIT,
    };

    const params: Record<string, string> = { ...baseParams };
    let seq = 0;
    const nextParam: TParamFactory = (val: string) => {
      const name = `ag_${seq++}`;
      params[name] = val;
      return name;
    };

    const selectCols: string[] = [];
    const groupAliases: string[] = [];
    const columns: IAggregateColumn[] = [];
    const sqlAliasToColumnKey = new Map<string, string>();
    const columnKeyToSqlAlias = new Map<string, string>();

    if (agg.timeBucketSec !== undefined) {
      const sec = Math.max(10, Math.min(86_400, Math.floor(agg.timeBucketSec)));
      selectCols.push(`formatDateTime(toStartOfInterval(ts, INTERVAL ${sec} SECOND), '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS _bucket`);
      groupAliases.push('_bucket');
      columns.push({ key: '_bucket', label: 'Time', role: 'time' });
      sqlAliasToColumnKey.set('_bucket', '_bucket');
      columnKeyToSqlAlias.set('_bucket', '_bucket');
    }

    agg.groupBy.forEach((g, idx) => {
      const sqlAlias = `_g${idx}`;
      const colKey = TelemetryQueryFields.fieldDisplayKey(g);
      selectCols.push(`${clickhouseFieldExpr(g, nextParam)} AS ${sqlAlias}`);
      groupAliases.push(sqlAlias);
      columns.push({ key: colKey, label: colKey, role: 'group' });
      sqlAliasToColumnKey.set(sqlAlias, colKey);
      columnKeyToSqlAlias.set(colKey, sqlAlias);
    });

    agg.metrics.forEach((m, idx) => {
      const sqlAlias = `_m${idx}`;
      selectCols.push(`${compileMetricSql(m, nextParam)} AS ${sqlAlias}`);
      columns.push({ key: m.alias, label: m.label, role: 'metric', unit: m.unit });
      sqlAliasToColumnKey.set(sqlAlias, m.alias);
      columnKeyToSqlAlias.set(m.alias, sqlAlias);
      columnKeyToSqlAlias.set(m.label, sqlAlias);
    });

    const defaultSortAlias = agg.timeBucketSec !== undefined ? '_bucket' : '_m0';
    const defaultSortDir = agg.timeBucketSec !== undefined ? 'ASC' : 'DESC';
    const orderAlias = (agg.sortBy ? columnKeyToSqlAlias.get(agg.sortBy.column) : undefined) ?? defaultSortAlias;
    const orderDir = agg.sortBy ? (agg.sortBy.dir === 'asc' ? 'ASC' : 'DESC') : defaultSortDir;

    const groupClause = groupAliases.length > 0 ? `GROUP BY ${groupAliases.join(', ')}` : '';
    const limit = Math.max(1, Math.min(QUERY_MAX_LIMIT, Math.floor(agg.limit)));
    const sql = `SELECT ${selectCols.join(', ')} FROM telemetry_events ${baseWhereSql} ${groupClause} ORDER BY ${orderAlias} ${orderDir} LIMIT ${limit}`;
    const countSql = `SELECT count() AS c FROM telemetry_events ${baseWhereSql}`;

    const kind: IAggregateResult['kind'] = agg.timeBucketSec !== undefined
      ? 'timeseries'
      : agg.groupBy.length > 0
        ? 'table'
        : 'scalar';

    return { sql, countSql, params, kind, columns, sqlAliasToColumnKey };
  }
}
