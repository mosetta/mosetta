import { Errors } from '@mosetta/core';
import { TelemetryStorageError } from './errors';
import { TelemetryQueryDataset } from './queryDataset';
import type { ITelemetryMqlReader } from './queryEngine';
import type { ITelemetryMqlExecution, TTelemetryDataset } from './queryMqlTypes';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import { QUERY_DEFAULT_LIMIT } from './queryTypes';
import type { TFilterNode, TQueryFieldRef } from './queryTypes';
import type { IAggregateResult } from './types';

function fieldName(field: TQueryFieldRef): string {
  return field.kind === 'system' ? field.field : `attrs.${field.key}`;
}

function quoted(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatFilter(node: TFilterNode): string {
  switch (node.type) {
    case 'and':
    case 'or':
      return `(${node.items.map(formatFilter).join(` ${node.type} `)})`;
    case 'not':
      return `NOT (${formatFilter(node.item)})`;
    case 'compare':
      return `${fieldName(node.field)}${node.op}${quoted(node.timestampIso ?? node.value)}`;
    case 'text':
      return quoted(node.value);
    case 'exists':
      return `has:${fieldName(node.field)}`;
    default:
      return Errors.assertNever(node, 'legacy MQL filter');
  }
}

function alignLegacyTimeseries(result: IAggregateResult, plan: ITelemetryMqlExecution): IAggregateResult {
  const shift = plan.matchedGroups?.bucketShiftMs;
  const seconds = plan.parsed.aggregate?.timeBucketSec;
  if (!shift || !seconds || result.kind !== 'timeseries') return result;
  if (shift % (seconds * 1000) !== 0) throw new TelemetryStorageError('Legacy telemetry does not support this comparison interval');
  const rows = result.rows.map((row) => {
    const time = Date.parse(String(row._bucket));
    if (!Number.isFinite(time)) return row;
    return { ...row, _bucket: new Date(time + shift).toISOString().replace(/\.000Z$/, 'Z') };
  });
  return { ...result, rows };
}

export class TelemetryQueryLegacyReader {
  static async execute(reader: ITelemetryMqlReader, plan: ITelemetryMqlExecution): Promise<TTelemetryDataset> {
    const { parsed, meta, projectId } = plan;
    if (meta.source !== 'raw' || parsed.funnel) {
      throw new TelemetryStorageError('The telemetry reader does not support this MQL dataset');
    }
    const filter = parsed.filter ? formatFilter(parsed.filter) : '';
    const to = new Date(Date.parse(meta.to) - 1).toISOString();
    const bounds = { projectId, from: meta.from, to };
    if (parsed.aggregate) {
      const { pipe } = TelemetryTimeRangeParser.splitPipe(parsed.raw);
      const result = await reader.aggregate({ ...bounds, q: `${filter} ${pipe}`.trim() });
      return TelemetryQueryDataset.aggregate({ ...alignLegacyTimeseries(result, plan), query: parsed.raw }, meta);
    }
    const result = await reader.query({ ...bounds, q: filter, limit: parsed.eventLimit ?? QUERY_DEFAULT_LIMIT });
    return TelemetryQueryDataset.events(result, parsed.raw, meta);
  }
}
