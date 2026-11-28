import {
  TelemetryQueryError,
  aggregateEvents,
  evaluateFilter,
  extractFilterPart,
  parseTelemetryQuery,
  resolveQueryTimeBounds,
} from './query';
import type {
  IAggregateQuery,
  IAggregateResult,
  IPipelineEdge,
  IPipelineQuery,
  IPipelineResult,
  IPipelineStageNode,
  ITelemetryAttrFilter,
  ITelemetryEvent,
  ITelemetryQuery,
  ITelemetryQueryResult,
  ITelemetryStore,
  TTelemetryListener,
  TTelemetryStage,
} from './types';

const STAGE_ORDER: Record<TTelemetryStage, number> = {
  edge: 0,
  gate: 1,
  route: 2,
  ssr: 3,
  action: 4,
  worker: 5,
  client: 7,
};

function eventStageOrder(ev: { readonly stage: TTelemetryStage; readonly name: string }): number {
  if (ev.stage === 'edge' && (ev.name === 'request.end' || ev.name === 'response.sent' || ev.name.endsWith('.end') || ev.name.endsWith('.finish'))) {
    return 6;
  }
  return STAGE_ORDER[ev.stage];
}

function matchesAttrFilters(event: ITelemetryEvent, filters: readonly ITelemetryAttrFilter[] | undefined): boolean {
  if (!filters || filters.length === 0) return true;
  for (const filter of filters) {
    const val = event.attrs[filter.key];
    if (val === undefined || val === null) return false;
    if (String(val) !== filter.value) return false;
  }
  return true;
}

function matchesTimeWindow(ts: string, from?: string, to?: string): boolean {
  if (from && ts < from) return false;
  if (to && ts > to) return false;
  return true;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return Math.round(sorted[idx] * 100) / 100;
}

/** Build a pipeline transition graph from a flat list of events. */
export function computePipelineFromEvents(events: readonly ITelemetryEvent[]): IPipelineResult {
  const routesSet = new Set<string>();
  const allTraces = new Set<string>();
  const allVisitors = new Set<string>();
  let totalErrors = 0;

  interface IStageAcc {
    stage: TTelemetryStage;
    traces: Set<string>;
    visitors: Set<string>;
    events: number;
    errors: number;
    durations: number[];
    firstSeenOrder: number;
  }

  const byName = new Map<string, IStageAcc>();
  const byTrace = new Map<string, ITelemetryEvent[]>();

  let seq = 0;
  for (const ev of events) {
    if (ev.route) routesSet.add(ev.route);
    if (ev.traceId) allTraces.add(ev.traceId);
    if (ev.visitorHash) allVisitors.add(ev.visitorHash);
    const isErr = ev.kind === 'error' || ev.level === 'error' || ev.statusCode >= 500;
    if (isErr) totalErrors++;

    let acc = byName.get(ev.name);
    if (!acc) {
      acc = {
        stage: ev.stage,
        traces: new Set(),
        visitors: new Set(),
        events: 0,
        errors: 0,
        durations: [],
        firstSeenOrder: seq++,
      };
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

  const edgeMap = new Map<string, { from: string; to: string; traces: Set<string>; errors: number }>();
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

  const rootTraces = allTraces.size;
  const rootVisitors = allVisitors.size;
  const nodes: IPipelineStageNode[] = [...byName.entries()]
    .sort(([nameA, a], [nameB, b]) => (eventStageOrder({ stage: a.stage, name: nameA }) - eventStageOrder({ stage: b.stage, name: nameB })) || (b.traces.size - a.traces.size) || (a.firstSeenOrder - b.firstSeenOrder))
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
        p50Ms: quantile(sorted, 0.5),
        p95Ms: quantile(sorted, 0.95),
        shareOfRoot: rootTraces > 0 ? Math.round((traces / rootTraces) * 1000) / 10 : 0,
      };
    });

  const edges: IPipelineEdge[] = [...edgeMap.values()]
    .sort((a, b) => b.traces.size - a.traces.size)
    .slice(0, 64)
    .map((e) => ({
      from: e.from,
      to: e.to,
      traces: e.traces.size,
      errors: e.errors,
    }));

  return {
    rootTraces,
    rootVisitors,
    totalEvents: events.length,
    totalErrors,
    routes: [...routesSet].sort(),
    nodes,
    edges,
  };
}

/**
 * In-memory ring-buffer telemetry store for local `mosetta dev`, unit tests, and lightweight setups
 * without ClickHouse. Implements the full ITelemetryStore contract including attr filtering and live tail.
 */
export class MemoryTelemetryStore implements ITelemetryStore {
  private readonly maxEvents: number;

  private readonly events: ITelemetryEvent[] = [];

  private readonly listeners = new Map<string, Set<TTelemetryListener>>();

  constructor(maxEvents = 20_000) {
    this.maxEvents = Math.max(100, maxEvents);
  }

  get size(): number {
    return this.events.length;
  }

  writeBatch(batch: readonly ITelemetryEvent[]): Promise<void> {
    if (batch.length === 0) return Promise.resolve();
    const byProject = new Map<string, ITelemetryEvent[]>();
    for (const ev of batch) {
      this.events.push(ev);
      const bucket = byProject.get(ev.projectId);
      if (bucket) bucket.push(ev);
      else byProject.set(ev.projectId, [ev]);
    }
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    for (const [projectId, projectEvents] of byProject) {
      const subs = this.listeners.get(projectId);
      if (subs) {
        for (const fn of subs) fn(projectEvents);
      }
      const wildcard = this.listeners.get('*');
      if (wildcard) {
        for (const fn of wildcard) fn(projectEvents);
      }
    }
    return Promise.resolve();
  }

  query(q: ITelemetryQuery): Promise<ITelemetryQueryResult> {
    const limit = Math.max(1, Math.min(500, q.limit ?? 100));
    const offset = Math.max(0, q.offset ?? 0);
    const searchLower = q.search?.trim().toLowerCase() ?? '';
    let parsedQuery = null;
    if (q.q && q.q.trim()) {
      const parsed = parseTelemetryQuery(extractFilterPart(q.q));
      if (!parsed.ok) return Promise.reject(new TelemetryQueryError(parsed.error, parsed.offset));
      parsedQuery = parsed.query;
    }
    const filterAst = parsedQuery?.filter ?? null;
    const timeBounds = resolveQueryTimeBounds(parsedQuery, { from: q.from, to: q.to });

    const matched: ITelemetryEvent[] = [];
    for (let i = this.events.length - 1; i >= 0; i--) {
      const ev = this.events[i];
      if (q.projectId && ev.projectId !== q.projectId) continue;
      if (!matchesTimeWindow(ev.ts, timeBounds.from, timeBounds.to)) continue;
      if (filterAst && !evaluateFilter(filterAst, ev)) continue;
      if (q.traceId && ev.traceId !== q.traceId) continue;
      if (q.route && ev.route !== q.route) continue;
      if (q.name && ev.name !== q.name) continue;
      if (q.stage && ev.stage !== q.stage) continue;
      if (q.kind && ev.kind !== q.kind) continue;
      if (q.level && ev.level !== q.level) continue;
      if (q.tileName && ev.tileName !== q.tileName) continue;
      if (q.errorFingerprint && ev.errorFingerprint !== q.errorFingerprint) continue;
      if (!matchesAttrFilters(ev, q.attrFilters)) continue;
      if (searchLower) {
        const hay = `${ev.name} ${ev.message} ${ev.path} ${ev.route} ${ev.tileName} ${JSON.stringify(ev.attrs)}`.toLowerCase();
        if (!hay.includes(searchLower)) continue;
      }
      matched.push(ev);
    }

    const slice = matched.slice(offset, offset + limit);
    return Promise.resolve({
      events: slice,
      total: matched.length,
      hasMore: offset + slice.length < matched.length,
    });
  }

  pipeline(q: IPipelineQuery): Promise<IPipelineResult> {
    let parsedQuery = null;
    if (q.q && q.q.trim()) {
      const parsed = parseTelemetryQuery(extractFilterPart(q.q));
      if (!parsed.ok) return Promise.reject(new TelemetryQueryError(parsed.error, parsed.offset));
      parsedQuery = parsed.query;
    }
    const filterAst = parsedQuery?.filter ?? null;
    const timeBounds = resolveQueryTimeBounds(parsedQuery, { from: q.from, to: q.to });
    const filtered: ITelemetryEvent[] = [];
    for (const ev of this.events) {
      if (q.projectId && ev.projectId !== q.projectId) continue;
      if (!matchesTimeWindow(ev.ts, timeBounds.from, timeBounds.to)) continue;
      if (filterAst && !evaluateFilter(filterAst, ev)) continue;
      if (q.route && ev.route !== q.route) continue;
      if (!matchesAttrFilters(ev, q.attrFilters)) continue;
      filtered.push(ev);
    }
    return Promise.resolve(computePipelineFromEvents(filtered));
  }

  aggregate(q: IAggregateQuery): Promise<IAggregateResult> {
    const parsed = parseTelemetryQuery(q.q);
    if (!parsed.ok) return Promise.reject(new TelemetryQueryError(parsed.error, parsed.offset));
    const timeBounds = resolveQueryTimeBounds(parsed.query, { from: q.from, to: q.to });
    const scoped: ITelemetryEvent[] = [];
    for (const ev of this.events) {
      if (q.projectId && ev.projectId !== q.projectId) continue;
      if (!matchesTimeWindow(ev.ts, timeBounds.from, timeBounds.to)) continue;
      scoped.push(ev);
    }
    return Promise.resolve(aggregateEvents(scoped, parsed.query));
  }

  subscribe(projectId: string, listener: TTelemetryListener): () => void {
    const key = projectId || '*';
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(key);
    };
  }
}
