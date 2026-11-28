import { TelemetryQueryEvaluator } from './queryEvaluator';
import type {
  IPipelineEdge,
  IPipelineResult,
  IPipelineStageNode,
  ITelemetryEvent,
  TTelemetryStage,
} from './types';

const STAGE_ORDER: Readonly<Record<TTelemetryStage, number>> = {
  edge: 0,
  gate: 1,
  route: 2,
  ssr: 3,
  action: 4,
  worker: 5,
  client: 7,
};

interface IStageAcc {
  stage: TTelemetryStage;
  readonly traces: Set<string>;
  readonly visitors: Set<string>;
  events: number;
  errors: number;
  readonly durations: number[];
  readonly firstSeenOrder: number;
}

interface IEdgeAcc {
  readonly from: string;
  readonly to: string;
  readonly traces: Set<string>;
  errors: number;
}

function eventStageOrder(ev: { readonly stage: TTelemetryStage; readonly name: string }): number {
  if (
    ev.stage === 'edge'
    && (ev.name === 'request.end' || ev.name === 'response.sent' || ev.name.endsWith('.end') || ev.name.endsWith('.finish'))
  ) {
    return 6;
  }
  return STAGE_ORDER[ev.stage];
}

function isErrorEvent(ev: ITelemetryEvent): boolean {
  return ev.kind === 'error' || ev.level === 'error' || ev.statusCode >= 500;
}

function buildEdges(byTrace: ReadonlyMap<string, readonly ITelemetryEvent[]>): IPipelineEdge[] {
  const edgeMap = new Map<string, IEdgeAcc>();
  for (const [traceId, traceEvents] of byTrace) {
    const ordered = [...traceEvents].sort((a, b) => a.ts.localeCompare(b.ts) || (eventStageOrder(a) - eventStageOrder(b)));
    let prevName = '';
    for (const ev of ordered) {
      if (ev.name === prevName) continue;
      if (prevName) {
        const key = `${prevName}\u0000${ev.name}`;
        let edge = edgeMap.get(key);
        if (!edge) {
          edge = { from: prevName, to: ev.name, traces: new Set(), errors: 0 };
          edgeMap.set(key, edge);
        }
        edge.traces.add(traceId);
        if (ev.kind === 'error' || ev.level === 'error') edge.errors++;
      }
      prevName = ev.name;
    }
  }
  return [...edgeMap.values()]
    .sort((a, b) => b.traces.size - a.traces.size)
    .slice(0, 64)
    .map((e) => ({
      from: e.from,
      to: e.to,
      traces: e.traces.size,
      errors: e.errors,
    }));
}

function buildNodes(byName: ReadonlyMap<string, IStageAcc>, rootTraces: number): IPipelineStageNode[] {
  return [...byName.entries()]
    .sort(([nameA, a], [nameB, b]) => (
      (eventStageOrder({ stage: a.stage, name: nameA }) - eventStageOrder({ stage: b.stage, name: nameB }))
      || (b.traces.size - a.traces.size)
      || (a.firstSeenOrder - b.firstSeenOrder)
    ))
    .map(([name, acc]) => {
      const sorted = [...acc.durations].sort((a, b) => a - b);
      const traces = acc.traces.size || acc.events;
      return {
        name,
        stage: acc.stage,
        traces,
        visitors: acc.visitors.size,
        events: acc.events,
        errors: acc.errors,
        p50Ms: TelemetryQueryEvaluator.quantile(sorted, 0.5),
        p95Ms: TelemetryQueryEvaluator.quantile(sorted, 0.95),
        shareOfRoot: rootTraces > 0 ? Math.round((traces / rootTraces) * 1000) / 10 : 0,
      };
    });
}

/** Builds a stage transition pipeline graph from an in-memory list of telemetry events. */
export class MemoryPipelineBuilder {
  static compute(events: readonly ITelemetryEvent[]): IPipelineResult {
    const routesSet = new Set<string>();
    const allTraces = new Set<string>();
    const allVisitors = new Set<string>();
    const byName = new Map<string, IStageAcc>();
    const byTrace = new Map<string, ITelemetryEvent[]>();
    let totalErrors = 0;
    let seq = 0;

    for (const ev of events) {
      if (ev.route) routesSet.add(ev.route);
      if (ev.traceId) allTraces.add(ev.traceId);
      if (ev.visitorHash) allVisitors.add(ev.visitorHash);
      const isErr = isErrorEvent(ev);
      if (isErr) totalErrors++;

      let acc = byName.get(ev.name);
      if (!acc) {
        acc = { stage: ev.stage, traces: new Set(), visitors: new Set(), events: 0, errors: 0, durations: [], firstSeenOrder: seq++ };
        byName.set(ev.name, acc);
      }
      acc.events++;
      if (isErr) acc.errors++;
      if (ev.traceId) acc.traces.add(ev.traceId);
      if (ev.visitorHash) acc.visitors.add(ev.visitorHash);
      if (ev.durationMs > 0) acc.durations.push(ev.durationMs);

      if (ev.traceId) {
        const list = byTrace.get(ev.traceId);
        if (list) list.push(ev);
        else byTrace.set(ev.traceId, [ev]);
      }
    }

    const rootTraces = allTraces.size;
    return {
      rootTraces,
      rootVisitors: allVisitors.size,
      totalEvents: events.length,
      totalErrors,
      routes: [...routesSet].sort(),
      nodes: buildNodes(byName, rootTraces),
      edges: buildEdges(byTrace),
    };
  }
}
