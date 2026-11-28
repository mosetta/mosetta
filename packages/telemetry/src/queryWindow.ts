import { Errors } from '@mosetta/core';
import { TelemetryQueryParser } from './queryParser';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import type { IQueryTimeWindowInfo, TFilterNode } from './queryTypes';

interface ITsBoundsAcc {
  fromMs?: number;
  toMs?: number;
  hasRelativeTs: boolean;
  hasAbsoluteTs: boolean;
}

function recordTsCompare(node: Extract<TFilterNode, { readonly type: 'compare' }>, acc: ITsBoundsAcc): void {
  if (node.field.kind !== 'system' || node.field.field !== 'ts' || node.timestampMs === undefined) return;
  if (/^-\d+(?:s|m|h|d)$/i.test(node.value.trim())) acc.hasRelativeTs = true;
  else acc.hasAbsoluteTs = true;

  if (node.op === '>' || node.op === '>=') {
    acc.fromMs = acc.fromMs === undefined ? node.timestampMs : Math.max(acc.fromMs, node.timestampMs);
  } else if (node.op === '<' || node.op === '<=') {
    acc.toMs = acc.toMs === undefined ? node.timestampMs : Math.min(acc.toMs, node.timestampMs);
  }
}

function collectTsBounds(node: TFilterNode | null, acc: ITsBoundsAcc): void {
  if (!node) return;
  switch (node.type) {
    case 'and':
    case 'or':
      for (const item of node.items) collectTsBounds(item, acc);
      return;
    case 'not':
      collectTsBounds(node.item, acc);
      return;
    case 'compare':
      recordTsCompare(node, acc);
      return;
    case 'exists':
    case 'text':
      return;
    default:
      Errors.assertNever(node, 'collectTsBounds');
  }
}

/** Resolves the concrete [fromMs, toMs] execution time window for a telemetry query string. */
export class TelemetryQueryWindow {
  static describe(
    input: string,
    executedAtMs = Date.now(),
    defaultDurationMs = 60 * 60_000,
  ): IQueryTimeWindowInfo {
    const parsed = TelemetryQueryParser.parse(TelemetryTimeRangeParser.extractFilterPart(input), { nowMs: executedAtMs });
    if (!parsed.ok) {
      return { fromMs: executedAtMs - defaultDurationMs, toMs: executedAtMs, isPinned: false, isAll: false };
    }
    if (parsed.query.timeRange?.kind === 'all') return { isPinned: false, isAll: true };
    if (parsed.query.timeRange?.kind === 'relative') {
      return {
        fromMs: executedAtMs - parsed.query.timeRange.durationMs,
        toMs: executedAtMs,
        isPinned: false,
        isAll: false,
      };
    }
    if (parsed.query.hasTsFilter) {
      const acc: ITsBoundsAcc = { hasRelativeTs: false, hasAbsoluteTs: false };
      collectTsBounds(parsed.query.filter, acc);
      return {
        fromMs: acc.fromMs,
        toMs: acc.toMs ?? executedAtMs,
        isPinned: acc.hasAbsoluteTs && !acc.hasRelativeTs && acc.fromMs !== undefined && acc.toMs !== undefined,
        isAll: false,
      };
    }
    return { fromMs: executedAtMs - defaultDurationMs, toMs: executedAtMs, isPinned: false, isAll: false };
  }
}
