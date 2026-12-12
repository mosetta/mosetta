import type { ITelemetryDatasetMeta, ITelemetryDatasetRow, TTelemetryDataset } from './queryMqlTypes';
import { QUERY_MAX_LIMIT, TelemetryQueryFields } from './queryTypes';
import type { IAggregateSpec, IParsedTelemetryQuery, IQueryFunnelSpec } from './queryTypes';
import type { IAggregateColumn, IAggregateResult, ITelemetryQueryResult } from './types';

const EVENT_COLUMNS: readonly IAggregateColumn[] = [
  { key: 'ts', label: 'Time', role: 'time' },
  { key: 'name', label: 'Event', role: 'group' },
  { key: 'route', label: 'Route', role: 'group' },
  { key: 'stage', label: 'Stage', role: 'group' },
  { key: 'level', label: 'Level', role: 'group' },
  { key: 'durationMs', label: 'Duration', role: 'metric', unit: 'ms' },
  { key: 'statusCode', label: 'Status', role: 'group' },
  { key: 'message', label: 'Message', role: 'group' },
  { key: 'traceId', label: 'Trace', role: 'group' },
  { key: 'errorFingerprint', label: 'Fingerprint', role: 'group' },
];

const FUNNEL_COLUMNS: readonly IAggregateColumn[] = [
  { key: 'step', label: 'Step', role: 'group' },
  { key: 'label', label: 'Filter', role: 'group' },
  { key: 'count', label: 'Visitors', role: 'metric', unit: 'count' },
  { key: 'conversionFromFirstPct', label: 'From first step', role: 'metric', unit: 'percent' },
  { key: 'conversionFromPreviousPct', label: 'From previous step', role: 'metric', unit: 'percent' },
];

export interface IQueryFunnelCounts {
  readonly group: string;
  readonly counts: readonly number[];
}

export interface IQueryFunnelEvaluation {
  readonly groups: readonly IQueryFunnelCounts[];
  readonly totalEvents: number;
}

function percentage(value: number, baseline: number): number {
  return baseline ? Math.round((value * 10_000) / baseline) / 100 : 0;
}

function funnelColumns(funnel: IQueryFunnelSpec): readonly IAggregateColumn[] {
  if (!funnel.groupBy) return FUNNEL_COLUMNS;
  const key = TelemetryQueryFields.fieldDisplayKey(funnel.groupBy);
  return [{ key, label: key, role: 'group' }, ...FUNNEL_COLUMNS];
}

function funnelRows(funnel: IQueryFunnelSpec, groups: readonly IQueryFunnelCounts[]): ITelemetryDatasetRow[] {
  const groupKey = funnel.groupBy ? TelemetryQueryFields.fieldDisplayKey(funnel.groupBy) : undefined;
  return groups.flatMap(({ group, counts }) => funnel.steps.map(({ label }, index) => {
    const count = counts[index] ?? 0;
    return {
      ...(groupKey ? { [groupKey]: group } : {}),
      step: index + 1,
      label,
      count,
      conversionFromFirstPct: percentage(count, counts[0] ?? 0),
      conversionFromPreviousPct: percentage(count, counts[Math.max(0, index - 1)] ?? 0),
    };
  }));
}

export class TelemetryQueryDataset {
  static aggregateColumns(aggregate: IAggregateSpec): IAggregateColumn[] {
    const columns: IAggregateColumn[] = [];
    if (aggregate.timeBucketSec !== undefined) columns.push({ key: '_bucket', label: 'Time', role: 'time' });
    for (const field of aggregate.groupBy) {
      const key = TelemetryQueryFields.fieldDisplayKey(field);
      columns.push({ key, label: key, role: 'group' });
    }
    for (const { alias: key, label, unit } of aggregate.metrics) {
      columns.push({ key, label, role: 'metric', unit });
    }
    return columns;
  }

  static aggregateKind(aggregate: IAggregateSpec): IAggregateResult['kind'] {
    if (aggregate.timeBucketSec !== undefined) return 'timeseries';
    return aggregate.groupBy.length === 0 ? 'scalar' : 'table';
  }

  static aggregate(result: IAggregateResult, meta: ITelemetryDatasetMeta): TTelemetryDataset {
    return { ...result, kind: result.kind === 'scalar' ? 'kpi' : result.kind, meta };
  }

  static events(result: ITelemetryQueryResult, query: string, meta: ITelemetryDatasetMeta): TTelemetryDataset {
    return {
      kind: 'events', columns: EVENT_COLUMNS, rows: result.events,
      query, totalEvents: result.total, hasMore: result.hasMore, meta,
    };
  }

  static funnelGroupLimit(funnel: IQueryFunnelSpec): number {
    return Math.floor(QUERY_MAX_LIMIT / funnel.steps.length);
  }

  static funnel(
    parsed: IParsedTelemetryQuery & { readonly funnel: IQueryFunnelSpec },
    result: IQueryFunnelEvaluation,
    meta: ITelemetryDatasetMeta,
  ): TTelemetryDataset {
    const { funnel, raw: query } = parsed;
    return {
      kind: 'funnel', columns: funnelColumns(funnel), rows: funnelRows(funnel, result.groups),
      query, totalEvents: result.totalEvents, meta,
    };
  }

  static empty(parsed: IParsedTelemetryQuery, meta: ITelemetryDatasetMeta): TTelemetryDataset {
    if (parsed.aggregate) {
      return this.aggregate({
        kind: this.aggregateKind(parsed.aggregate),
        columns: this.aggregateColumns(parsed.aggregate), rows: [], totalEvents: 0, query: parsed.raw,
      }, meta);
    }
    if (parsed.funnel) {
      return this.funnel({ ...parsed, funnel: parsed.funnel }, { groups: [], totalEvents: 0 }, meta);
    }
    return this.events({ events: [], total: 0, hasMore: false }, parsed.raw, meta);
  }
}
