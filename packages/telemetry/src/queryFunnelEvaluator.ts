import { TelemetryQueryDataset } from './queryDataset';
import type { IQueryFunnelCounts } from './queryDataset';
import { TelemetryQueryMetricEvaluator } from './queryMetricEvaluator';
import type { IQueryFunnelSpec, TFilterNode } from './queryTypes';
import type { ITelemetryEvent } from './types';

interface IVisitorProgress {
  readonly step: number;
  readonly timestamp: number;
}

interface IFunnelGroup {
  readonly visitors: Map<string, IVisitorProgress>;
  readonly counts: number[];
}

type TFunnelPredicate = (node: TFilterNode, event: ITelemetryEvent) => boolean;

function getGroup(groups: Map<string, IFunnelGroup>, key: string, steps: number): IFunnelGroup {
  let group = groups.get(key);
  if (!group) {
    group = { visitors: new Map(), counts: new Array<number>(steps).fill(0) };
    groups.set(key, group);
  }
  return group;
}

function advanceVisitor(group: IFunnelGroup, event: ITelemetryEvent, context: {
  readonly funnel: IQueryFunnelSpec;
  readonly matches: TFunnelPredicate;
  readonly timestamp: number;
}): void {
  const { funnel, matches, timestamp } = context;
  const progress = group.visitors.get(event.visitorHash);
  if (progress && timestamp <= progress.timestamp) return;
  const next = progress ? progress.step + 1 : 0;
  const step = funnel.steps[next];
  if (!step || !matches(step.filter, event)) return;
  group.visitors.set(event.visitorHash, { step: next, timestamp });
  group.counts[next]++;
}

export class TelemetryFunnelEvaluator {
  static count(
    events: readonly ITelemetryEvent[],
    funnel: IQueryFunnelSpec,
    matches: TFunnelPredicate,
  ): readonly IQueryFunnelCounts[] {
    const groups = new Map<string, IFunnelGroup>();
    if (!funnel.groupBy) getGroup(groups, '', funnel.steps.length);
    const chronological = events.map((event) => ({ event, timestamp: Date.parse(event.ts) }))
      .sort((a, b) => a.timestamp - b.timestamp);
    for (const { event, timestamp } of chronological) {
      if (!event.visitorHash || !Number.isFinite(timestamp)) continue;
      const key = funnel.groupBy ? TelemetryQueryMetricEvaluator.fieldString(event, funnel.groupBy) ?? '' : '';
      advanceVisitor(getGroup(groups, key, funnel.steps.length), event, { funnel, matches, timestamp });
    }

    return [...groups.entries()]
      .filter(([, group]) => !funnel.groupBy || group.counts[0] > 0)
      .map(([group, { counts }]) => ({ group, counts }))
      .sort((a, b) => b.counts[0] - a.counts[0] || (a.group < b.group ? -1 : a.group > b.group ? 1 : 0))
      .slice(0, TelemetryQueryDataset.funnelGroupLimit(funnel));
  }
}
