import { Errors } from '@mosetta/core';
import type { ITelemetryDatasetRow, TTelemetryDataset } from './queryMqlTypes';
import { TELEMETRY_DAY_MS } from './queryRetention';
import type { IAggregateSpec, IParsedTelemetryQuery, TFilterNode } from './queryTypes';

function shiftFilter(node: TFilterNode, offsetMs: number): TFilterNode {
  switch (node.type) {
    case 'and':
    case 'or':
      return { ...node, items: node.items.map((item) => shiftFilter(item, offsetMs)) };
    case 'not':
      return { ...node, item: shiftFilter(node.item, offsetMs) };
    case 'compare': {
      if (node.timestampMs === undefined) return node;
      const timestampMs = node.timestampMs - offsetMs;
      return { ...node, timestampMs, timestampIso: new Date(timestampMs).toISOString() };
    }
    case 'exists':
    case 'text':
      return node;
    default:
      return Errors.assertNever(node, 'compare filter');
  }
}

function compareRow(
  row: ITelemetryDatasetRow,
  baseline: ITelemetryDatasetRow | undefined,
  metrics: readonly string[],
): ITelemetryDatasetRow {
  const prev: Record<string, number | null> = {};
  const delta: Record<string, number | null> = {};
  const deltaPct: Record<string, number | null> = {};
  for (const key of metrics) {
    const value = row[key];
    const before = baseline?.[key];
    prev[key] = typeof before === 'number' ? before : null;
    delta[key] = typeof value === 'number' && typeof before === 'number' ? value - before : null;
    deltaPct[key] = delta[key] !== null && before ? (delta[key] * 100) / Number(before) : null;
  }
  return { ...row, prev, delta, deltaPct };
}

export class TelemetryQueryComparison {
  static shiftMs(value: NonNullable<IAggregateSpec['compare']>, durationMs: number): number {
    if (value === 'prev') return durationMs;
    return value === '24h' ? TELEMETRY_DAY_MS : 7 * TELEMETRY_DAY_MS;
  }

  static shiftedQuery(parsed: IParsedTelemetryQuery, offsetMs: number): IParsedTelemetryQuery {
    const aggregate = parsed.aggregate;
    return {
      ...parsed,
      filter: parsed.filter ? shiftFilter(parsed.filter, offsetMs) : null,
      aggregate: aggregate && {
        ...aggregate,
        metrics: aggregate.metrics.map((metric) => metric.filter
          ? { ...metric, filter: shiftFilter(metric.filter, offsetMs) }
          : metric),
      },
    };
  }

  static dimensionKeys(dataset: TTelemetryDataset): string[] {
    return dataset.columns.filter(({ role }) => role !== 'metric').map(({ key }) => key);
  }

  static groupKey(row: ITelemetryDatasetRow, dimensions: readonly string[]): string {
    const parts = dimensions.map((key) => {
      const value = row[key];
      return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    });
    return JSON.stringify(parts);
  }

  static merge(current: TTelemetryDataset, previous: TTelemetryDataset): TTelemetryDataset {
    if (current.kind === 'events' || previous.kind === 'events') return current;
    const dimensions = this.dimensionKeys(current);
    const metrics = current.columns.filter(({ role }) => role === 'metric').map(({ key }) => key);
    const baseline = new Map(previous.rows.map((row) => [this.groupKey(row, dimensions), row]));
    return {
      ...current,
      rows: current.rows.map((row) => compareRow(row, baseline.get(this.groupKey(row, dimensions)), metrics)),
      meta: {
        ...current.meta,
        previous: previous.meta,
        warnings: [...current.meta.warnings, ...previous.meta.warnings.map((warning) => `Previous window: ${warning}`)],
      },
    };
  }
}
