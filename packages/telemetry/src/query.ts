export { TelemetryQueryError } from './errors';
export { TelemetryQueryCompiler } from './queryCompiler';
export { TelemetryQueryEvaluator } from './queryEvaluator';
export { TelemetryQueryLexer } from './queryLexer';
export type { IParseTelemetryQueryOptions } from './queryParser';
export { TelemetryQueryParser } from './queryParser';
export { TelemetryQueryPipeParser } from './queryPipeParser';
export type { IQueryPipeSplit, IQueryTimeBounds, IQueryTimeBoundsFallback } from './queryTimeRange';
export { TelemetryTimeRangeParser } from './queryTimeRange';
export { TelemetryQueryWindow } from './queryWindow';
export { TELEMETRY_QUERY_FIELDS, TelemetryQueryFields } from './queryTypes';
export type {
  IAggregateMetricSpec,
  IAggregateSortSpec,
  IAggregateSpec,
  IClickHouseAggregatePlan,
  IClickHouseSqlFragment,
  IParsedTelemetryQuery,
  IQueryTimeWindowInfo,
  TAggregateFn,
  TCompareOp,
  TFilterNode,
  TQueryFieldRef,
  TQueryTimeRange,
  TSystemQueryField,
  TTelemetryQueryParseResult,
} from './queryTypes';

import { TelemetryQueryCompiler } from './queryCompiler';
import { TelemetryQueryEvaluator } from './queryEvaluator';
import type { IParseTelemetryQueryOptions } from './queryParser';
import { TelemetryQueryParser } from './queryParser';
import type { IQueryTimeBounds, IQueryTimeBoundsFallback } from './queryTimeRange';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import { TelemetryQueryFields } from './queryTypes';
import type {
  IClickHouseAggregatePlan,
  IClickHouseSqlFragment,
  IParsedTelemetryQuery,
  IQueryTimeWindowInfo,
  TFilterNode,
  TQueryFieldRef,
  TTelemetryQueryParseResult,
} from './queryTypes';
import type { IAggregateResult, ITelemetryEvent } from './types';

/** @deprecated Use TelemetryQueryFields.isNumericSystemField(...) instead. */
export function isNumericSystemField(field: TQueryFieldRef): boolean {
  return TelemetryQueryFields.isNumericSystemField(field);
}

/** @deprecated Use TelemetryQueryFields.fieldDisplayKey(...) instead. */
export function fieldDisplayKey(field: TQueryFieldRef): string {
  return TelemetryQueryFields.fieldDisplayKey(field);
}

/** @deprecated Use TelemetryQueryFields.resolveQueryField(...) instead. */
export function resolveQueryField(raw: string, offset: number): TQueryFieldRef {
  return TelemetryQueryFields.resolveQueryField(raw, offset);
}

/**
 * Parse a one-line telemetry query (filter + optional time range + optional | aggregation pipes).
 * @deprecated Use TelemetryQueryParser.parse(...) instead.
 */
export function parseTelemetryQuery(
  input: string,
  options: IParseTelemetryQueryOptions = {},
): TTelemetryQueryParseResult {
  return TelemetryQueryParser.parse(input, options);
}

/**
 * Resolve effective ISO `from` / `to` time bounds from a parsed query's `last=...` / `ts` clauses.
 * @deprecated Use TelemetryTimeRangeParser.resolveQueryTimeBounds(...) instead.
 */
export function resolveQueryTimeBounds(
  parsed: IParsedTelemetryQuery | null,
  fallback: IQueryTimeBoundsFallback = {},
): IQueryTimeBounds {
  return TelemetryTimeRangeParser.resolveQueryTimeBounds(parsed, fallback);
}

/**
 * Extract only the filter portion before any unquoted "|".
 * @deprecated Use TelemetryTimeRangeParser.extractFilterPart(...) instead.
 */
export function extractFilterPart(input: string): string {
  return TelemetryTimeRangeParser.extractFilterPart(input);
}

/**
 * Detect whether a query string declares an explicit time window (`last=<val>` or `ts<op>...`).
 * @deprecated Use TelemetryTimeRangeParser.extractQueryTimeRange(...) instead.
 */
export function extractQueryTimeRange(input: string): string | null {
  return TelemetryTimeRangeParser.extractQueryTimeRange(input);
}

/**
 * Set or replace `last=<value>` in a telemetry query string while preserving all other filters and `| pipes`.
 * @deprecated Use TelemetryTimeRangeParser.setQueryTimeRange(...) instead.
 */
export function setQueryTimeRange(current: string, range: string): string {
  return TelemetryTimeRangeParser.setQueryTimeRange(current, range);
}

/**
 * Replace any `last=...` or `ts<op>...` clauses with an explicit pinned UTC time window (`ts>=... ts<=...`).
 * @deprecated Use TelemetryTimeRangeParser.pinQueryTimeRange(...) instead.
 */
export function pinQueryTimeRange(current: string, fromIso: string, toIso: string): string {
  return TelemetryTimeRangeParser.pinQueryTimeRange(current, fromIso, toIso);
}

/**
 * Describe the concrete [fromMs, toMs] window a query executes against at `executedAtMs`.
 * @deprecated Use TelemetryQueryEvaluator.describeTimeWindow(...) instead.
 */
export function describeQueryTimeWindow(
  input: string,
  executedAtMs = Date.now(),
  defaultDurationMs = 60 * 60_000,
): IQueryTimeWindowInfo {
  return TelemetryQueryEvaluator.describeTimeWindow(input, executedAtMs, defaultDurationMs);
}

/**
 * Quote a value if it contains whitespace or query syntax characters.
 * @deprecated Use TelemetryTimeRangeParser.formatQueryValue(...) instead.
 */
export function formatQueryValue(value: string): string {
  return TelemetryTimeRangeParser.formatQueryValue(value);
}

/**
 * Append a filter term before any active "|" pipe without duplicating an existing identical term.
 * @deprecated Use TelemetryTimeRangeParser.appendQueryFilter(...) instead.
 */
export function appendQueryFilter(current: string, field: string, value: string): string {
  return TelemetryTimeRangeParser.appendQueryFilter(current, field, value);
}

/**
 * Evaluate a parsed filter AST against a single telemetry event.
 * @deprecated Use TelemetryQueryEvaluator.evaluateFilter(...) instead.
 */
export function evaluateFilter(node: TFilterNode | null, ev: ITelemetryEvent): boolean {
  return TelemetryQueryEvaluator.evaluateFilter(node, ev);
}

/**
 * Run filter + aggregation pipeline in memory (used by MemoryTelemetryStore / mosetta dev).
 * @deprecated Use TelemetryQueryEvaluator.aggregateEvents(...) instead.
 */
export function aggregateEvents(events: readonly ITelemetryEvent[], parsed: IParsedTelemetryQuery): IAggregateResult {
  return TelemetryQueryEvaluator.aggregateEvents(events, parsed);
}

/**
 * Compile a parsed filter AST into a 100% parameterized ClickHouse boolean SQL expression.
 * @deprecated Use TelemetryQueryCompiler.compileFilterToClickHouse(...) instead.
 */
export function compileFilterToClickHouse(
  node: TFilterNode | null,
  paramPrefix = 'q',
): IClickHouseSqlFragment {
  return TelemetryQueryCompiler.compileFilterToClickHouse(node, paramPrefix);
}

/**
 * Compile a parsed aggregate query into a parameterized ClickHouse SELECT ... GROUP BY plan.
 * @deprecated Use TelemetryQueryCompiler.compileAggregateToClickHouse(...) instead.
 */
export function compileAggregateToClickHouse(
  parsed: IParsedTelemetryQuery,
  baseWhereSql: string,
  baseParams: Record<string, string>,
): IClickHouseAggregatePlan {
  return TelemetryQueryCompiler.compileAggregateToClickHouse(parsed, baseWhereSql, baseParams);
}
