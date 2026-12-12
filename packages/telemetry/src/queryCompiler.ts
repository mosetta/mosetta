import { Errors } from '@mosetta/core';
import { TelemetryQueryDataset } from './queryDataset';
import { TelemetryQueryMetricCompiler } from './queryMetricCompiler';
import type { IQueryAggregateSqlOptions } from './queryMqlTypes';
import {
  NUMERIC_SYSTEM_FIELDS,
  QUERY_DEFAULT_LIMIT,
  QUERY_MAX_LIMIT,
  TelemetryQueryFields,
} from './queryTypes';
import type {
  IAggregateSpec,
  IClickHouseAggregatePlan,
  IClickHouseSqlFragment,
  IParsedTelemetryQuery,
  IQueryFunnelSpec,
  TFilterNode,
  TQueryFieldRef,
} from './queryTypes';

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

function compileAttrStringMatch(
  value: string,
  field: string,
  context: { readonly expr: string; readonly nextParam: TParamFactory },
): string {
  const { expr, nextParam } = context;
  const parameter = nextParam(value);
  const key = `{${nextParam(field)}:String}`;
  const hasString = `mapContains(attrs_str, ${key})`;
  const hasNumber = `mapContains(attrs_num, ${key})`;
  if (value.includes('*')) {
    const actual = `if(${hasNumber}, toString(attrs_num[${key}]), ${expr})`;
    return `((${hasString} OR ${hasNumber}) AND ${compileWildcardMatch(actual, value, nextParam)})`;
  }
  const exact = `(${expr} = {${parameter}:String} AND ${hasString})`;
  const number = value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(number)) return exact;
  const numeric = `(${hasNumber} AND attrs_num[${key}] = {${nextParam(String(number))}:Float64})`;
  return `(${exact} OR ${numeric})`;
}

function compileStringCompare(
  node: Extract<TFilterNode, { readonly type: 'compare' }>,
  expr: string,
  nextParam: TParamFactory,
): string {
  const wildcard = node.value.includes('*');
  if (node.field.kind === 'attr') {
    const match = compileAttrStringMatch(node.value, node.field.key, { expr, nextParam });
    return node.op === '!=' ? `(NOT ${match})` : match;
  }
  if (!wildcard) return `${expr} ${node.op} {${nextParam(node.value)}:String}`;
  const match = compileWildcardMatch(expr, node.value, nextParam);
  return node.op === '!=' ? `(NOT (${match}))` : match;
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
    const predicate = `${expr} ${node.op} {${nextParam(String(node.numericValue))}:Float64}`;
    return node.field.kind === 'attr' ? `ifNull(${predicate}, ${node.op === '!=' ? 1 : 0})` : predicate;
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
      if (node.field.field === 'ts') return '1';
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

function groupFieldExpr(field: TQueryFieldRef, nextParam: TParamFactory): string {
  if (field.kind === 'attr') {
    const key = nextParam(field.key);
    return `if(mapContains(attrs_num, {${key}:String}), toString(attrs_num[{${key}:String}]), attrs_str[{${key}:String}])`;
  }
  if (field.field === 'ts') return 'concat(replaceOne(toString(ts, \'UTC\'), \' \', \'T\'), \'Z\')';
  return clickhouseFieldExpr(field, nextParam);
}

function aggregateHaving(
  groupAliases: readonly string[],
  params: Record<string, string>,
  options: IQueryAggregateSqlOptions,
): string {
  if (!options.matchedGroups || groupAliases.length === 0) return '';
  params.mql_groups = `[${[...options.matchedGroups.keys].join(',')}]`;
  const values = groupAliases.map((alias) => `toString(${alias})`);
  return `HAVING has(JSONExtract({mql_groups:String}, 'Array(Array(String))'), [${values.join(', ')}])`;
}

function createParameterFactory(params: Record<string, string>, prefix: string): TParamFactory {
  let seq = 0;
  return (value: string) => {
    const name = `${prefix}_${seq++}`;
    params[name] = value;
    return name;
  };
}

function compileBucket(
  seconds: number,
  nextParam: TParamFactory,
  options: IQueryAggregateSqlOptions,
): string {
  const time = options.rollup ? 'bucket' : 'ts';
  const shift = options.matchedGroups?.bucketShiftMs;
  const aligned = shift ? `addMilliseconds(${time}, {${nextParam(String(shift))}:Int64})` : time;
  const step = Math.max(10, Math.min(86_400, Math.floor(seconds)));
  return `formatDateTime(toStartOfInterval(${aligned}, INTERVAL ${step} SECOND), '%Y-%m-%dT%H:%i:%SZ', 'UTC')`;
}

/** Compiles parsed telemetry filter ASTs and aggregate specs into parameterized ClickHouse SQL. */
export class TelemetryQueryCompiler {
  static compileFilterToClickHouse(node: TFilterNode | null, paramPrefix = 'q'): IClickHouseSqlFragment {
    if (!node) return { sql: '', params: {} };
    const params: Record<string, string> = {};
    const nextParam = createParameterFactory(params, paramPrefix);
    return { sql: compileFilterNode(node, nextParam), params };
  }

  static compileAggregateToClickHouse(
    parsed: IParsedTelemetryQuery,
    baseWhereSql: string,
    baseParams: Record<string, string>,
  ): IClickHouseAggregatePlan {
    return this.compileMqlAggregate(parsed, { sql: baseWhereSql, params: baseParams });
  }

  static compileMqlAggregate(
    parsed: IParsedTelemetryQuery,
    where: IClickHouseSqlFragment,
    options: IQueryAggregateSqlOptions = {},
  ): IClickHouseAggregatePlan {
    const agg: IAggregateSpec = parsed.aggregate ?? {
      metrics: [{ fn: 'count', alias: 'count', label: 'count', unit: 'count' }],
      groupBy: [],
      limit: QUERY_DEFAULT_LIMIT,
    };
    const params: Record<string, string> = { ...where.params };
    const nextParam = createParameterFactory(params, 'ag');
    const selectCols: string[] = [];
    const groupAliases: string[] = [];
    const sqlAliasToColumnKey = new Map<string, string>();
    const columnKeyToSqlAlias = new Map<string, string>();

    if (agg.timeBucketSec !== undefined) {
      selectCols.push(`${compileBucket(agg.timeBucketSec, nextParam, options)} AS _bucket`);
      groupAliases.push('_bucket');
      sqlAliasToColumnKey.set('_bucket', '_bucket');
      columnKeyToSqlAlias.set('_bucket', '_bucket');
    }

    agg.groupBy.forEach((field, index) => {
      const sqlAlias = `_g${index}`;
      const key = TelemetryQueryFields.fieldDisplayKey(field);
      selectCols.push(`${groupFieldExpr(field, nextParam)} AS ${sqlAlias}`);
      groupAliases.push(sqlAlias);
      sqlAliasToColumnKey.set(sqlAlias, key);
      columnKeyToSqlAlias.set(key, sqlAlias);
    });

    const expressions = {
      numeric: (field: TQueryFieldRef) => clickhouseNumericExpr(field, nextParam),
      group: (field: TQueryFieldRef) => groupFieldExpr(field, nextParam),
      filter: (node: TFilterNode) => compileFilterNode(node, nextParam),
    };
    agg.metrics.forEach((metric, index) => {
      const sqlAlias = `_m${index}`;
      const expression = options.rollup
        ? TelemetryQueryMetricCompiler.rollup(metric)
        : TelemetryQueryMetricCompiler.raw(metric, expressions);
      selectCols.push(`${expression} AS ${sqlAlias}`);
      sqlAliasToColumnKey.set(sqlAlias, metric.alias);
      columnKeyToSqlAlias.set(metric.alias, sqlAlias);
      columnKeyToSqlAlias.set(metric.label, sqlAlias);
    });

    const defaultSortAlias = agg.timeBucketSec !== undefined ? '_bucket' : '_m0';
    const defaultSortDir = agg.timeBucketSec !== undefined ? 'ASC' : 'DESC';
    const orderAlias = (agg.sortBy ? columnKeyToSqlAlias.get(agg.sortBy.column) : undefined) ?? defaultSortAlias;
    const orderDir = agg.sortBy ? agg.sortBy.dir.toUpperCase() : defaultSortDir;
    const orderBy = [`${orderAlias} ${orderDir}`, ...groupAliases.filter((alias) => alias !== orderAlias)].join(', ');
    const groupBy = groupAliases.length > 0 ? `GROUP BY ${groupAliases.join(', ')}` : '';
    const having = aggregateHaving(groupAliases, params, options);
    const limit = Math.max(1, Math.min(QUERY_MAX_LIMIT, Math.floor(agg.limit)));
    const [table, countExpr] = options.rollup ? ['telemetry_stage_rollups', 'countMerge(events)'] : ['telemetry_events', 'count()'];
    const sql = `SELECT ${selectCols.join(', ')} FROM ${table} ${where.sql} ${groupBy} ${having} ORDER BY ${orderBy} LIMIT ${limit}`;
    const countSql = `SELECT ${countExpr} AS c FROM ${table} ${where.sql}`;

    return {
      sql, countSql, params, sqlAliasToColumnKey,
      kind: TelemetryQueryDataset.aggregateKind(agg), columns: TelemetryQueryDataset.aggregateColumns(agg),
    };
  }

  static compileFunnelToClickHouse(
    funnel: IQueryFunnelSpec,
    where: IClickHouseSqlFragment,
    windowMs: number,
  ): IClickHouseSqlFragment {
    const params = { ...where.params, funnel_window: String(windowMs) };
    const nextParam = createParameterFactory(params, 'fu');
    const group = funnel.groupBy ? groupFieldExpr(funnel.groupBy, nextParam) : '\'\'';
    const predicates = funnel.steps.map(({ filter }) => `toUInt8(${compileFilterNode(filter, nextParam)})`).join(', ');
    const steps = funnel.steps.map((_, index) => `countIf(_level >= ${index + 1}) AS _step${index + 1}`);
    const inner = `SELECT ${group} AS _group,
      windowFunnel({funnel_window:UInt64}, 'strict_increase')(toUInt64(toUnixTimestamp64Milli(ts)), ${predicates}) AS _level
      FROM telemetry_events ${where.sql} AND visitor_hash != ''
      GROUP BY visitor_hash${funnel.groupBy ? ', _group' : ''}`;
    const groupBy = funnel.groupBy ? 'WHERE _level >= 1 GROUP BY _group ORDER BY _step1 DESC, _group ASC' : '';
    const outerGroup = funnel.groupBy ? '_group' : '\'\' AS _group';
    const sql = `SELECT ${outerGroup}, ${steps.join(', ')} FROM (${inner}) ${groupBy} LIMIT ${TelemetryQueryDataset.funnelGroupLimit(funnel)}`;
    return { sql, params };
  }
}
