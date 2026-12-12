import { ErrorGate } from '@mosetta/core/internal';
import type { TResult } from '@mosetta/core/internal';
import { TelemetryQueryError } from './errors';
import { MemoryPipelineBuilder } from './memoryPipeline';
import { TelemetryQueryDataset } from './queryDataset';
import { TelemetryQueryEvaluator } from './queryEvaluator';
import type { ITelemetryMqlExecution, TTelemetryDataset } from './queryMqlTypes';
import { TelemetryQueryParser } from './queryParser';
import { TelemetryQueryRetention } from './queryRetention';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import { QUERY_DEFAULT_LIMIT } from './queryTypes';
import type { IParsedTelemetryQuery } from './queryTypes';
import { computeStackHash } from './symbolicateTypes';
import type {
  IAggregateQuery,
  IAggregateResult,
  IPipelineQuery,
  IPipelineResult,
  ISymbolicatedStack,
  ISymbolicatedStackRecord,
  ITelemetryAttrFilter,
  ITelemetryEvent,
  ITelemetryQuery,
  ITelemetryQueryResult,
  ITelemetryStore,
  IUnsymbolicatedStack,
  TTelemetryListener,
} from './types';

const EXACT_FILTER_KEYS: ReadonlyArray<keyof Pick<
  ITelemetryQuery,
  'traceId' | 'route' | 'name' | 'stage' | 'kind' | 'level' | 'tileName' | 'errorFingerprint'
>> = ['traceId', 'route', 'name', 'stage', 'kind', 'level', 'tileName', 'errorFingerprint'];

function matchesAttrFilters(event: ITelemetryEvent, filters: readonly ITelemetryAttrFilter[] | undefined): boolean {
  if (!filters || filters.length === 0) return true;
  for (const filter of filters) {
    const val = event.attrs[filter.key];
    if (val === undefined || val === null || String(val) !== filter.value) return false;
  }
  return true;
}

function matchesTimeWindow(ts: string, from?: string, to?: string): boolean {
  if (from && ts < from) return false;
  if (to && ts > to) return false;
  return true;
}

function matchesExactFields(ev: ITelemetryEvent, q: ITelemetryQuery): boolean {
  for (const key of EXACT_FILTER_KEYS) {
    const expected = q[key];
    if (expected && ev[key] !== expected) return false;
  }
  return true;
}

function matchesSearch(ev: ITelemetryEvent, searchLower: string): boolean {
  if (!searchLower) return true;
  const hay = `${ev.name} ${ev.message} ${ev.path} ${ev.route} ${ev.tileName} ${JSON.stringify(ev.attrs)}`.toLowerCase();
  return hay.includes(searchLower);
}

function parseOptionalFilterQuery(raw: string | undefined): TResult<IParsedTelemetryQuery | null, TelemetryQueryError> {
  if (!raw || !raw.trim()) return ErrorGate.ok(null);
  const parsed = TelemetryQueryParser.parse(TelemetryTimeRangeParser.extractFilterPart(raw));
  if (!parsed.ok) return ErrorGate.fail(new TelemetryQueryError(parsed.error, parsed.offset));
  return ErrorGate.ok(parsed.query);
}

function matchesQueryEvent(
  ev: ITelemetryEvent,
  q: ITelemetryQuery,
  ctx: { readonly from?: string; readonly to?: string; readonly searchLower: string; readonly parsed: IParsedTelemetryQuery | null },
): boolean {
  if (q.projectId && ev.projectId !== q.projectId) return false;
  if (!matchesTimeWindow(ev.ts, ctx.from, ctx.to)) return false;
  if (ctx.parsed?.filter && !TelemetryQueryEvaluator.evaluateFilter(ctx.parsed.filter, ev)) return false;
  return matchesExactFields(ev, q) && matchesAttrFilters(ev, q.attrFilters) && matchesSearch(ev, ctx.searchLower);
}

export { MemoryPipelineBuilder } from './memoryPipeline';

/**
 * In-memory ring-buffer telemetry store for local `mosetta dev`, unit tests, and lightweight setups
 * without ClickHouse. Implements the full ITelemetryStore contract including attr filtering and live tail.
 */
export class MemoryTelemetryStore implements ITelemetryStore {
  private readonly maxEvents: number;

  private readonly events: ITelemetryEvent[] = [];

  private readonly symbolicated = new Map<string, ISymbolicatedStack>();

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
    this.notifyListeners(byProject);
    return Promise.resolve();
  }

  private notifyListeners(byProject: ReadonlyMap<string, readonly ITelemetryEvent[]>): void {
    const wildcard = this.listeners.get('*');
    for (const [projectId, projectEvents] of byProject) {
      const subs = this.listeners.get(projectId);
      if (subs) {
        for (const fn of subs) fn(projectEvents);
      }
      if (wildcard) {
        for (const fn of wildcard) fn(projectEvents);
      }
    }
  }

  query(q: ITelemetryQuery): Promise<ITelemetryQueryResult> {
    const parsedRes = parseOptionalFilterQuery(q.q);
    if (!parsedRes.ok) return Promise.reject(parsedRes.error);

    const limit = Math.max(1, Math.min(500, q.limit ?? 100));
    const offset = Math.max(0, q.offset ?? 0);
    const timeBounds = TelemetryTimeRangeParser.resolveQueryTimeBounds(parsedRes.value, { from: q.from, to: q.to });
    const ctx = { ...timeBounds, searchLower: q.search?.trim().toLowerCase() ?? '', parsed: parsedRes.value };

    const matched: ITelemetryEvent[] = [];
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (matchesQueryEvent(this.events[i], q, ctx)) matched.push(this.events[i]);
    }

    const slice = matched.slice(offset, offset + limit).map((ev) => this.attachStack(ev));
    return Promise.resolve({
      events: slice,
      total: matched.length,
      hasMore: offset + slice.length < matched.length,
    });
  }

  private attachStack(event: ITelemetryEvent): ITelemetryEvent {
    const stack = event.attrs.stack;
    if (typeof stack !== 'string' || !stack) return event;
    const hash = event.stackHash ?? computeStackHash({
      tileBrand: event.tileBrand, tileName: event.tileName, tileVersion: event.tileVersion,
      tileSide: event.tileSide, rawStack: stack,
    });
    const symbolicated = this.symbolicated.get(`${event.projectId}:${hash}`);
    return { ...event, stackHash: hash, ...(symbolicated ? { symbolicated } : {}) };
  }

  executeMql(plan: ITelemetryMqlExecution): Promise<TTelemetryDataset> {
    const { parsed, meta, projectId, matchedGroups } = plan;
    const { fromMs, toMs } = TelemetryQueryRetention.executionBounds(meta);
    const scoped = this.events.filter((event) => {
      const ts = Date.parse(event.ts);
      return event.projectId === projectId && ts >= fromMs && ts < toMs;
    });
    if (parsed.aggregate) {
      return Promise.resolve(TelemetryQueryDataset.aggregate(TelemetryQueryEvaluator.aggregateEvents(scoped, parsed, matchedGroups), meta));
    }
    if (parsed.funnel) {
      const query = { ...parsed, funnel: parsed.funnel };
      return Promise.resolve(TelemetryQueryDataset.funnel(query, TelemetryQueryEvaluator.funnelEvents(scoped, query), meta));
    }
    const matched = scoped.filter((event) => TelemetryQueryEvaluator.evaluateFilter(parsed.filter, event));
    matched.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
    const limit = parsed.eventLimit ?? QUERY_DEFAULT_LIMIT;
    return Promise.resolve(TelemetryQueryDataset.events({
      events: matched.slice(0, limit).map((ev) => this.attachStack(ev)),
      total: matched.length,
      hasMore: matched.length > limit,
    }, parsed.raw, meta));
  }

  writeSymbolicatedStacks(records: readonly ISymbolicatedStackRecord[]): Promise<void> {
    const now = new Date().toISOString();
    for (const rec of records) {
      this.symbolicated.set(`${rec.projectId}:${rec.stackHash}`, {
        stackHash: rec.stackHash,
        resolvedStack: rec.resolvedStack,
        topFile: rec.topFile,
        topLine: rec.topLine,
        topCol: rec.topCol,
        topFunction: rec.topFunction,
        status: rec.status,
        symbolicatedAt: rec.symbolicatedAt ?? now,
      });
    }
    return Promise.resolve();
  }

  getSymbolicatedStacks(projectId: string, stackHashes: readonly string[]): Promise<ReadonlyMap<string, ISymbolicatedStack>> {
    const out = new Map<string, ISymbolicatedStack>();
    for (const hash of stackHashes) {
      const sym = this.symbolicated.get(`${projectId}:${hash}`);
      if (sym) out.set(hash, sym);
    }
    return Promise.resolve(out);
  }

  listUnsymbolicatedStacks(limit: number): Promise<readonly IUnsymbolicatedStack[]> {
    const seen = new Set<string>();
    const out: IUnsymbolicatedStack[] = [];
    for (let i = this.events.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const ev = this.events[i];
      const rawStack = typeof ev.attrs.stack === 'string' ? ev.attrs.stack : '';
      if (!rawStack || !ev.projectId) continue;
      const stackHash = ev.stackHash ?? computeStackHash({
        tileBrand: ev.tileBrand,
        tileName: ev.tileName,
        tileVersion: ev.tileVersion,
        tileSide: ev.tileSide,
        rawStack,
      });
      const key = `${ev.projectId}:${stackHash}`;
      if (seen.has(key) || this.symbolicated.has(key)) continue;
      seen.add(key);
      out.push({
        projectId: ev.projectId,
        stackHash,
        tileBrand: ev.tileBrand,
        tileName: ev.tileName,
        tileVersion: ev.tileVersion,
        tileSide: ev.tileSide,
        rawStack,
      });
    }
    return Promise.resolve(out);
  }

  pipeline(q: IPipelineQuery): Promise<IPipelineResult> {
    const parsedRes = parseOptionalFilterQuery(q.q);
    if (!parsedRes.ok) return Promise.reject(parsedRes.error);

    const filterAst = parsedRes.value?.filter ?? null;
    const timeBounds = TelemetryTimeRangeParser.resolveQueryTimeBounds(parsedRes.value, { from: q.from, to: q.to });
    const filtered: ITelemetryEvent[] = [];
    for (const ev of this.events) {
      if (q.projectId && ev.projectId !== q.projectId) continue;
      if (!matchesTimeWindow(ev.ts, timeBounds.from, timeBounds.to)) continue;
      if (filterAst && !TelemetryQueryEvaluator.evaluateFilter(filterAst, ev)) continue;
      if (q.route && ev.route !== q.route) continue;
      if (!matchesAttrFilters(ev, q.attrFilters)) continue;
      filtered.push(ev);
    }
    return Promise.resolve(MemoryPipelineBuilder.compute(filtered));
  }

  aggregate(q: IAggregateQuery): Promise<IAggregateResult> {
    const parsed = TelemetryQueryParser.parse(q.q);
    if (!parsed.ok) return Promise.reject(new TelemetryQueryError(parsed.error, parsed.offset));
    const timeBounds = TelemetryTimeRangeParser.resolveQueryTimeBounds(parsed.query, { from: q.from, to: q.to });
    const scoped: ITelemetryEvent[] = [];
    for (const ev of this.events) {
      if (q.projectId && ev.projectId !== q.projectId) continue;
      if (!matchesTimeWindow(ev.ts, timeBounds.from, timeBounds.to)) continue;
      scoped.push(ev);
    }
    return Promise.resolve(TelemetryQueryEvaluator.aggregateEvents(scoped, parsed.query));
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
