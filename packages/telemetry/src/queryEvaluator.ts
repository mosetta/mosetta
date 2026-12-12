import { Errors } from '@mosetta/core';
import { TelemetryQueryDataset } from './queryDataset';
import type { IQueryFunnelEvaluation } from './queryDataset';
import { TelemetryFunnelEvaluator } from './queryFunnelEvaluator';
import { TelemetryQueryMetricEvaluator } from './queryMetricEvaluator';
import type { IQueryMatchedGroups } from './queryMqlTypes';
import { QUERY_DEFAULT_LIMIT, TelemetryQueryFields } from './queryTypes';
import type {
  IAggregateSpec,
  IParsedTelemetryQuery,
  IQueryFunnelSpec,
  IQueryTimeWindowInfo,
  TCompareOp,
  TFilterNode,
} from './queryTypes';
import { TelemetryQueryWindow } from './queryWindow';
import type { IAggregateResult, ITelemetryEvent } from './types';

interface IGroupAccumulator {
  readonly keys: Record<string, string>;
  readonly metrics: TelemetryQueryMetricEvaluator;
}

function compareOrdered(actual: number, expected: number, op: TCompareOp): boolean {
  switch (op) {
    case '=':
      return actual === expected;
    case '!=':
      return actual !== expected;
    case '>':
      return actual > expected;
    case '>=':
      return actual >= expected;
    case '<':
      return actual < expected;
    case '<=':
      return actual <= expected;
    default:
      return Errors.assertNever(op, 'compareOrdered');
  }
}

function wildcardMatches(haystack: string, pattern: string): boolean {
  if (!pattern.includes('*')) return haystack === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'is').test(haystack);
}

function bucketIso(tsIso: string, bucketSec: number, shiftMs: number): string {
  const ms = Date.parse(tsIso) + shiftMs;
  if (!Number.isFinite(ms)) return tsIso;
  const stepMs = bucketSec * 1000;
  const snapped = Math.floor(ms / stepMs) * stepMs;
  return new Date(snapped).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function matchesNumericAttr(node: Extract<TFilterNode, { readonly type: 'compare' }>, ev: ITelemetryEvent): boolean {
  if (node.field.kind !== 'attr' || !node.value.trim()) return false;
  const actual = ev.attrs[node.field.key];
  return typeof actual === 'number' && actual === Number(node.value);
}

function evaluateCompare(node: Extract<TFilterNode, { readonly type: 'compare' }>, ev: ITelemetryEvent): boolean {
  if (node.timestampMs !== undefined && node.field.kind === 'system' && node.field.field === 'ts') {
    const actual = Date.parse(ev.ts);
    return Number.isFinite(actual) ? compareOrdered(actual, node.timestampMs, node.op) : node.op === '!=';
  }
  const isRangeOp = node.op === '>' || node.op === '>=' || node.op === '<' || node.op === '<=';
  if (node.numericValue !== undefined && (isRangeOp || TelemetryQueryFields.isNumericSystemField(node.field))) {
    const actual = TelemetryQueryMetricEvaluator.fieldNumber(ev, node.field);
    return actual !== null ? compareOrdered(actual, node.numericValue, node.op) : node.op === '!=';
  }
  const actual = TelemetryQueryMetricEvaluator.fieldString(ev, node.field);
  if (actual === null) return node.op === '!=';
  const matched = wildcardMatches(actual, node.value) || matchesNumericAttr(node, ev);
  return node.op === '!=' ? !matched : matched;
}

function buildGroupKey(
  ev: ITelemetryEvent,
  agg: IAggregateSpec,
  shiftMs: number,
): { readonly keyStr: string; readonly keys: Record<string, string> } {
  const keys: Record<string, string> = {};
  const parts: string[] = [];
  if (agg.timeBucketSec !== undefined) {
    const bucket = bucketIso(ev.ts, agg.timeBucketSec, shiftMs);
    keys._bucket = bucket;
    parts.push(bucket);
  }
  for (const field of agg.groupBy) {
    const key = TelemetryQueryFields.fieldDisplayKey(field);
    const value = TelemetryQueryMetricEvaluator.fieldString(ev, field) ?? '';
    keys[key] = value;
    parts.push(value);
  }
  return { keyStr: JSON.stringify(parts), keys };
}

function ensureGroup(
  groups: Map<string, IGroupAccumulator>,
  keyStr: string,
  keys: Record<string, string>,
): IGroupAccumulator {
  let group = groups.get(keyStr);
  if (!group) {
    group = { keys, metrics: new TelemetryQueryMetricEvaluator() };
    groups.set(keyStr, group);
  }
  return group;
}

function accumulateGroups(
  matched: readonly ITelemetryEvent[],
  agg: IAggregateSpec,
  options: {
    readonly matchedGroups?: IQueryMatchedGroups;
    readonly evaluate: (node: TFilterNode | null, event: ITelemetryEvent) => boolean;
  },
): Map<string, IGroupAccumulator> {
  const { matchedGroups, evaluate } = options;
  const groups = new Map<string, IGroupAccumulator>();
  for (const event of matched) {
    const { keyStr, keys } = buildGroupKey(event, agg, matchedGroups?.bucketShiftMs ?? 0);
    if (matchedGroups && !matchedGroups.keys.has(keyStr)) continue;
    const group = ensureGroup(groups, keyStr, keys);
    group.metrics.record(event, agg.metrics, evaluate);
  }
  if (groups.size === 0 && agg.groupBy.length === 0 && agg.timeBucketSec === undefined) {
    ensureGroup(groups, '[]', {});
  }
  return groups;
}

function orderValues(left: string | number, right: string | number): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Evaluates parsed telemetry filters, aggregates events in memory, and inspects concrete time windows. */
export class TelemetryQueryEvaluator {
  static quantile(sorted: readonly number[], q: number): number {
    return TelemetryQueryMetricEvaluator.quantile(sorted, q);
  }

  static evaluateFilter(node: TFilterNode | null, ev: ITelemetryEvent): boolean {
    if (!node) return true;
    switch (node.type) {
      case 'and':
        return node.items.every((item) => TelemetryQueryEvaluator.evaluateFilter(item, ev));
      case 'or':
        return node.items.some((item) => TelemetryQueryEvaluator.evaluateFilter(item, ev));
      case 'not':
        return !TelemetryQueryEvaluator.evaluateFilter(node.item, ev);
      case 'exists': {
        const s = TelemetryQueryMetricEvaluator.fieldString(ev, node.field);
        return s !== null && s !== '' && (!TelemetryQueryFields.isNumericSystemField(node.field) || s !== '0');
      }
      case 'text': {
        const needle = node.value.toLowerCase();
        const hay = `${ev.name} ${ev.message} ${ev.path} ${ev.route} ${ev.tileName} ${JSON.stringify(ev.attrs)}`.toLowerCase();
        return hay.includes(needle);
      }
      case 'compare':
        return evaluateCompare(node, ev);
      default:
        return Errors.assertNever(node, 'evaluateFilter');
    }
  }

  static aggregateEvents(
    events: readonly ITelemetryEvent[],
    parsed: IParsedTelemetryQuery,
    matchedGroups?: IQueryMatchedGroups,
  ): IAggregateResult {
    const matched = parsed.filter
      ? events.filter((ev) => TelemetryQueryEvaluator.evaluateFilter(parsed.filter, ev))
      : events;
    const agg: IAggregateSpec = parsed.aggregate ?? {
      metrics: [{ fn: 'count', alias: 'count', label: 'count', unit: 'count' }],
      groupBy: [],
      limit: QUERY_DEFAULT_LIMIT,
    };

    const groups = accumulateGroups(matched, agg, { matchedGroups, evaluate: this.evaluateFilter });
    const columns = TelemetryQueryDataset.aggregateColumns(agg);
    const rows: Array<Record<string, string | number>> = [...groups.values()].map(({ keys, metrics }) => {
      const row: Record<string, string | number> = { ...keys };
      for (const metric of agg.metrics) row[metric.alias] = metrics.metric(metric);
      return row;
    });

    const defaultSort = agg.timeBucketSec === undefined ? agg.metrics[0].alias : '_bucket';
    const sortCol = columns.find(({ key, label }) => key === agg.sortBy?.column || label === agg.sortBy?.column)?.key ?? defaultSort;
    const sortDir = agg.sortBy?.dir ?? (agg.timeBucketSec !== undefined ? 'asc' : 'desc');
    const dimensions = columns.filter(({ role }) => role !== 'metric').map(({ key }) => key);
    rows.sort((a, b) => {
      const cmp = orderValues(a[sortCol], b[sortCol]);
      if (cmp !== 0) return sortDir === 'asc' ? cmp : -cmp;
      for (const dimension of dimensions) {
        const tie = orderValues(a[dimension], b[dimension]);
        if (tie !== 0) return tie;
      }
      return 0;
    });

    return {
      kind: TelemetryQueryDataset.aggregateKind(agg), columns,
      rows: rows.slice(0, agg.limit), totalEvents: matched.length, query: parsed.raw,
    };
  }

  static funnelEvents(
    events: readonly ITelemetryEvent[],
    parsed: IParsedTelemetryQuery & { readonly funnel: IQueryFunnelSpec },
  ): IQueryFunnelEvaluation {
    const matched = events.filter((event) => this.evaluateFilter(parsed.filter, event));
    return {
      groups: TelemetryFunnelEvaluator.count(matched, parsed.funnel, (filter, ev) => this.evaluateFilter(filter, ev)),
      totalEvents: matched.length,
    };
  }

  static describeTimeWindow(
    input: string,
    executedAtMs = Date.now(),
    defaultDurationMs = 60 * 60_000,
  ): IQueryTimeWindowInfo {
    return TelemetryQueryWindow.describe(input, executedAtMs, defaultDurationMs);
  }
}
