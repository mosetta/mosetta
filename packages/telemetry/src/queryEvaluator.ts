import { Errors } from '@mosetta/core';
import { QUERY_DEFAULT_LIMIT, TelemetryQueryFields } from './queryTypes';
import type {
  IAggregateMetricSpec,
  IAggregateSpec,
  IParsedTelemetryQuery,
  IQueryTimeWindowInfo,
  TCompareOp,
  TFilterNode,
  TQueryFieldRef,
} from './queryTypes';
import { TelemetryQueryWindow } from './queryWindow';
import type { IAggregateColumn, IAggregateResult, ITelemetryEvent } from './types';

interface IGroupAcc {
  readonly keys: Record<string, string>;
  count: number;
  errors: number;
  readonly traces: Set<string>;
  readonly visitors: Set<string>;
  readonly numericValues: Map<string, number[]>;
}

function readEventFieldString(ev: ITelemetryEvent, field: TQueryFieldRef): string | null {
  const val = field.kind === 'system' ? ev[field.field] : ev.attrs[field.key];
  if (val === undefined || val === null) return null;
  return String(val);
}

function readEventFieldNumber(ev: ITelemetryEvent, field: TQueryFieldRef): number | null {
  const val = field.kind === 'system' ? ev[field.field] : ev.attrs[field.key];
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (field.kind === 'attr' && typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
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
  return new RegExp(`^${escaped}$`, 'i').test(haystack);
}

function computeQuantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return Math.round(sorted[idx] * 100) / 100;
}

function bucketIso(tsIso: string, bucketSec: number): string {
  const ms = Date.parse(tsIso);
  if (!Number.isFinite(ms)) return tsIso;
  const stepMs = bucketSec * 1000;
  const snapped = Math.floor(ms / stepMs) * stepMs;
  return new Date(snapped).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function evaluateCompare(node: Extract<TFilterNode, { readonly type: 'compare' }>, ev: ITelemetryEvent): boolean {
  if (node.timestampMs !== undefined && node.field.kind === 'system' && node.field.field === 'ts') {
    const actual = Date.parse(ev.ts);
    return Number.isFinite(actual) ? compareOrdered(actual, node.timestampMs, node.op) : node.op === '!=';
  }
  const isRangeOp = node.op === '>' || node.op === '>=' || node.op === '<' || node.op === '<=';
  if (node.numericValue !== undefined && (isRangeOp || TelemetryQueryFields.isNumericSystemField(node.field))) {
    const actual = readEventFieldNumber(ev, node.field);
    return actual !== null ? compareOrdered(actual, node.numericValue, node.op) : node.op === '!=';
  }
  const actual = readEventFieldString(ev, node.field);
  if (actual === null) return node.op === '!=';
  const matched = wildcardMatches(actual, node.value);
  return node.op === '!=' ? !matched : matched;
}

function computeNumericMetric(
  fn: 'p50' | 'p95' | 'min' | 'max' | 'sum' | 'avg',
  values: readonly number[],
): number {
  if (values.length === 0) return 0;
  const nums = [...values].sort((a, b) => a - b);
  switch (fn) {
    case 'p50':
      return computeQuantile(nums, 0.5);
    case 'p95':
      return computeQuantile(nums, 0.95);
    case 'min':
      return nums[0];
    case 'max':
      return nums[nums.length - 1];
    case 'sum':
      return Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
    case 'avg':
      return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100;
    default:
      return Errors.assertNever(fn, 'computeNumericMetric');
  }
}

function computeMetricValue(acc: IGroupAcc, metric: IAggregateMetricSpec): number {
  switch (metric.fn) {
    case 'count':
      return acc.count;
    case 'traces':
      return acc.traces.size;
    case 'visitors':
      return acc.visitors.size;
    case 'errors':
      return acc.errors;
    case 'p50':
    case 'p95':
    case 'min':
    case 'max':
    case 'sum':
    case 'avg':
      return computeNumericMetric(metric.fn, acc.numericValues.get(metric.alias) ?? []);
    default:
      return Errors.assertNever(metric.fn, 'computeMetricValue');
  }
}

function buildColumns(agg: IAggregateSpec): IAggregateColumn[] {
  const columns: IAggregateColumn[] = [];
  if (agg.timeBucketSec !== undefined) {
    columns.push({ key: '_bucket', label: 'Time', role: 'time' });
  }
  for (const g of agg.groupBy) {
    const k = TelemetryQueryFields.fieldDisplayKey(g);
    columns.push({ key: k, label: k, role: 'group' });
  }
  for (const m of agg.metrics) {
    columns.push({ key: m.alias, label: m.label, role: 'metric', unit: m.unit });
  }
  return columns;
}

function buildGroupKey(ev: ITelemetryEvent, agg: IAggregateSpec): { readonly keyStr: string; readonly keys: Record<string, string> } {
  const keys: Record<string, string> = {};
  const parts: string[] = [];
  if (agg.timeBucketSec !== undefined) {
    const b = bucketIso(ev.ts, agg.timeBucketSec);
    keys._bucket = b;
    parts.push(b);
  }
  for (const g of agg.groupBy) {
    const colKey = TelemetryQueryFields.fieldDisplayKey(g);
    const val = readEventFieldString(ev, g) ?? '';
    keys[colKey] = val;
    parts.push(val);
  }
  return { keyStr: parts.join('\u0000'), keys };
}

function recordNumericMetrics(acc: IGroupAcc, ev: ITelemetryEvent, metrics: readonly IAggregateMetricSpec[]): void {
  for (const m of metrics) {
    if (!m.field) continue;
    const num = readEventFieldNumber(ev, m.field);
    if (num === null) continue;
    let list = acc.numericValues.get(m.alias);
    if (!list) {
      list = [];
      acc.numericValues.set(m.alias, list);
    }
    list.push(num);
  }
}

function accumulateGroups(matched: readonly ITelemetryEvent[], agg: IAggregateSpec): Map<string, IGroupAcc> {
  const groups = new Map<string, IGroupAcc>();
  const ensureGroup = (keyStr: string, keys: Record<string, string>): IGroupAcc => {
    let acc = groups.get(keyStr);
    if (!acc) {
      acc = { keys, count: 0, errors: 0, traces: new Set(), visitors: new Set(), numericValues: new Map() };
      groups.set(keyStr, acc);
    }
    return acc;
  };

  for (const ev of matched) {
    const { keyStr, keys } = buildGroupKey(ev, agg);
    const acc = ensureGroup(keyStr, keys);
    acc.count++;
    if (ev.kind === 'error' || ev.level === 'error' || ev.statusCode >= 500) acc.errors++;
    if (ev.traceId) acc.traces.add(ev.traceId);
    if (ev.visitorHash) acc.visitors.add(ev.visitorHash);
    recordNumericMetrics(acc, ev, agg.metrics);
  }

  if (groups.size === 0 && agg.groupBy.length === 0 && agg.timeBucketSec === undefined) {
    ensureGroup('', {});
  }
  return groups;
}

/** Evaluates parsed telemetry filters, aggregates events in memory, and inspects concrete time windows. */
export class TelemetryQueryEvaluator {
  static quantile(sorted: readonly number[], q: number): number {
    return computeQuantile(sorted, q);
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
        const s = readEventFieldString(ev, node.field);
        return s !== null && s !== '';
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

  static aggregateEvents(events: readonly ITelemetryEvent[], parsed: IParsedTelemetryQuery): IAggregateResult {
    const matched = parsed.filter
      ? events.filter((ev) => TelemetryQueryEvaluator.evaluateFilter(parsed.filter, ev))
      : events;
    const agg: IAggregateSpec = parsed.aggregate ?? {
      metrics: [{ fn: 'count', alias: 'count', label: 'count', unit: 'count' }],
      groupBy: [],
      limit: QUERY_DEFAULT_LIMIT,
    };

    const groups = accumulateGroups(matched, agg);
    const columns = buildColumns(agg);
    const rows: Array<Record<string, string | number>> = [...groups.values()].map((acc) => {
      const row: Record<string, string | number> = { ...acc.keys };
      for (const m of agg.metrics) row[m.alias] = computeMetricValue(acc, m);
      return row;
    });

    const sortCol = agg.sortBy?.column ?? (agg.timeBucketSec !== undefined ? '_bucket' : agg.metrics[0].alias);
    const sortDir = agg.sortBy?.dir ?? (agg.timeBucketSec !== undefined ? 'asc' : 'desc');
    rows.sort((a, b) => {
      const av = a[sortCol];
      const bv = b[sortCol];
      const cmp = typeof av === 'number' && typeof bv === 'number'
        ? av - bv
        : String(av ?? '').localeCompare(String(bv ?? ''));
      return sortDir === 'asc' ? cmp : -cmp;
    });

    const kind: IAggregateResult['kind'] = agg.timeBucketSec !== undefined
      ? 'timeseries'
      : agg.groupBy.length > 0
        ? 'table'
        : 'scalar';
    return { kind, columns, rows: rows.slice(0, agg.limit), totalEvents: matched.length, query: parsed.raw };
  }

  static describeTimeWindow(
    input: string,
    executedAtMs = Date.now(),
    defaultDurationMs = 60 * 60_000,
  ): IQueryTimeWindowInfo {
    return TelemetryQueryWindow.describe(input, executedAtMs, defaultDurationMs);
  }
}
