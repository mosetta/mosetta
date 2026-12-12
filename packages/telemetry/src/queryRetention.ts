import { Errors } from '@mosetta/core';
import { TelemetryQueryError } from './errors';
import type { ITelemetryDatasetMeta, ITelemetryMqlQuery } from './queryMqlTypes';
import type { IParsedTelemetryQuery, TFilterNode, TQueryFieldRef } from './queryTypes';

export const TELEMETRY_DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const DEFAULT_QUERY_DURATION_MS = 60 * MINUTE_MS;
const ROLLUP_FIELDS = ['route', 'name', 'stage'] as const;
const ROLLUP_METRICS = ['count', 'visitors', 'traces', 'errors', 'error_rate', 'p50', 'p95'] as const;

export interface ITelemetryRetention {
  readonly rawDays: number;
  readonly rollupDays: number;
}

export const TELEMETRY_QUERY_RETENTION = {
  rawDays: 14,
  rollupDays: 180,
  rollupFields: ROLLUP_FIELDS,
  rollupMetrics: ROLLUP_METRICS,
} as const;

const ROLLUP_SYSTEM_FIELDS: ReadonlySet<string> = new Set(ROLLUP_FIELDS);
const ROLLUP_METRIC_NAMES: ReadonlySet<string> = new Set(ROLLUP_METRICS);

interface IWindowBounds {
  fromMs: number;
  toMs: number;
}

interface IResolvedQueryWindow {
  readonly parsed: IParsedTelemetryQuery;
  readonly bounds: IWindowBounds;
}

function isRollupField(field: TQueryFieldRef): boolean {
  return field.kind === 'system' && ROLLUP_SYSTEM_FIELDS.has(field.field);
}

function isRollupFilter(node: TFilterNode | null): boolean {
  if (!node) return true;
  switch (node.type) {
    case 'and':
    case 'or':
      return node.items.every(isRollupFilter);
    case 'not':
      return isRollupFilter(node.item);
    case 'compare':
    case 'exists':
      return isRollupField(node.field);
    case 'text':
      return false;
    default:
      return Errors.assertNever(node, 'rollup filter');
  }
}

function rollupAvailable(parsed: IParsedTelemetryQuery): boolean {
  const aggregate = parsed.aggregate;
  if (!aggregate || !isRollupFilter(parsed.filter) || !aggregate.groupBy.every(isRollupField)) return false;
  if (aggregate.timeBucketSec !== undefined && aggregate.timeBucketSec % 60 !== 0) return false;
  return aggregate.metrics.every(({ fn, field }) => ROLLUP_METRIC_NAMES.has(fn)
    && (!field || (field.kind === 'system' && field.field === 'durationMs')));
}

function bringIntoBounds(node: TFilterNode | null, bounds: IWindowBounds): TFilterNode | null {
  if (!node) return null;
  if (node.type === 'and') {
    const items = node.items.map((item) => bringIntoBounds(item, bounds)).filter((item) => item !== null);
    if (items.length <= 1) return items[0] ?? null;
    return { type: 'and', items };
  }
  if (node.type !== 'compare' || node.timestampMs === undefined) return node;

  const ts = node.timestampMs;
  switch (node.op) {
    case '>':
      bounds.fromMs = Math.max(bounds.fromMs, ts + 1);
      return null;
    case '>=':
      bounds.fromMs = Math.max(bounds.fromMs, ts);
      return null;
    case '<':
      bounds.toMs = Math.min(bounds.toMs, ts);
      return null;
    case '<=':
      bounds.toMs = Math.min(bounds.toMs, ts + 1);
      return null;
    case '=':
      bounds.fromMs = Math.max(bounds.fromMs, ts);
      bounds.toMs = Math.min(bounds.toMs, ts + 1);
      return null;
    case '!=':
      return node;
    default:
      return Errors.assertNever(node.op, 'query timestamp comparison');
  }
}

function parseBound(value: string | undefined, field: 'from' | 'to'): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !/^\d{4}-\d{2}-\d{2}(?:T.+(?:Z|[+-]\d{2}:\d{2}))?$/i.test(value)) {
    throw new TelemetryQueryError(`"${field}" must be an ISO timestamp with an explicit time zone`);
  }
  return ms;
}

export class TelemetryQueryRetention {
  static executionBounds(meta: ITelemetryDatasetMeta): IWindowBounds {
    const from = Date.parse(meta.from);
    const to = Date.parse(meta.to);
    if (meta.source !== 'rollup') return { fromMs: from, toMs: to };
    return { fromMs: Math.ceil(from / MINUTE_MS) * MINUTE_MS, toMs: Math.floor(to / MINUTE_MS) * MINUTE_MS };
  }

  static resolveBounds(
    parsed: IParsedTelemetryQuery,
    query: ITelemetryMqlQuery,
    nowMs: number,
  ): IResolvedQueryWindow {
    const from = parseBound(query.from, 'from');
    const to = parseBound(query.to, 'to');
    const duration = parsed.timeRange?.kind === 'all'
      ? TELEMETRY_QUERY_RETENTION.rollupDays * TELEMETRY_DAY_MS
      : parsed.timeRange?.durationMs ?? DEFAULT_QUERY_DURATION_MS;
    const requestedTo = to ?? nowMs;
    const requestedFrom = from ?? (parsed.timeRange ? requestedTo - duration : Number.NEGATIVE_INFINITY);
    const bounds = { fromMs: requestedFrom, toMs: requestedTo };
    const filter = bringIntoBounds(parsed.filter, bounds);
    if (!Number.isFinite(bounds.fromMs)) bounds.fromMs = bounds.toMs - duration;
    if (from !== undefined && to !== undefined && from >= to) {
      throw new TelemetryQueryError('"from" must be earlier than "to"');
    }
    return { parsed: { ...parsed, filter }, bounds };
  }

  static resolveSource(
    query: IResolvedQueryWindow,
    nowMs: number,
    retention: ITelemetryRetention,
  ): ITelemetryDatasetMeta {
    const { bounds: { fromMs, toMs }, parsed } = query;
    const from = new Date(fromMs).toISOString();
    const to = new Date(Math.max(fromMs, toMs)).toISOString();
    const withinRaw = toMs - fromMs <= retention.rawDays * TELEMETRY_DAY_MS
      && fromMs >= nowMs - retention.rawDays * TELEMETRY_DAY_MS - MINUTE_MS;
    if (withinRaw) return { source: 'raw', from, to, warnings: [] };
    if (toMs - fromMs > retention.rollupDays * TELEMETRY_DAY_MS
      || fromMs < nowMs - retention.rollupDays * TELEMETRY_DAY_MS - MINUTE_MS) {
      return { source: 'unavailable', from, to, warnings: [`Trends are retained for ${retention.rollupDays} days. Narrow the time window to query available data.`] };
    }
    if (!rollupAvailable(parsed)) {
      return {
        source: 'unavailable', from, to,
        warnings: [
          `This query needs Full detail (last ${retention.rawDays} days). Trends support ${ROLLUP_METRICS.join(', ')} grouped or filtered by route, name, or stage, with whole-minute time buckets.`,
        ],
      };
    }
    const unaligned = fromMs % MINUTE_MS !== 0 || toMs % MINUTE_MS !== 0;
    return {
      source: 'rollup', from, to,
      warnings: unaligned ? ['Trends include complete one-minute buckets within the selected window.'] : [],
    };
  }
}
