import { ClickHouseRowMapper } from './clickhouseMapper';
import type { IClickHouseRow } from './clickhouseMapper';
import { ClickHouseSqlBuilder } from './clickhouseSql';
import type { ClickHouseTelemetryClient } from './clickhouseClient';
import { TelemetryQueryCompiler } from './queryCompiler';
import { TelemetryQueryDataset } from './queryDataset';
import type { IQueryFunnelEvaluation } from './queryDataset';
import type { ITelemetryMqlExecution, TTelemetryDataset } from './queryMqlTypes';
import { TelemetryQueryRetention } from './queryRetention';
import { QUERY_DEFAULT_LIMIT } from './queryTypes';
import type { IClickHouseAggregatePlan, IClickHouseSqlFragment, IQueryFunnelSpec } from './queryTypes';
import type { IAggregateResult, ISymbolicatedStack, ITelemetryEvent, ITelemetryQueryResult } from './types';

interface IClickHouseEventRead {
  readonly projectId: string;
  readonly limit: number;
  readonly offset: number;
  readonly where: IClickHouseSqlFragment;
  readonly signal?: AbortSignal;
}

type TReadSymbolicated = (
  projectId: string,
  stackHashes: readonly string[],
  signal?: AbortSignal,
) => Promise<ReadonlyMap<string, ISymbolicatedStack>>;

interface ICountRow {
  readonly c: string | number;
}

function buildWhere(plan: ITelemetryMqlExecution): IClickHouseSqlFragment {
  const rollup = plan.meta.source === 'rollup';
  const timestamp = rollup ? 'bucket' : 'ts';
  const { fromMs, toMs } = TelemetryQueryRetention.executionBounds(plan.meta);
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const filter = TelemetryQueryCompiler.compileFilterToClickHouse(plan.parsed.filter, 'mql');
  const sql = `WHERE project_id = {project_id:String}
    AND ${timestamp} >= parseDateTime64BestEffort({from_ts:String}, 3, 'UTC')
    AND ${timestamp} < parseDateTime64BestEffort({to_ts:String}, 3, 'UTC')
    ${filter.sql ? `AND (${filter.sql})` : ''}`;
  return { sql, params: { project_id: plan.projectId, from_ts: from, to_ts: to, ...filter.params } };
}

function attachSymbolicated(ev: ITelemetryEvent, stacks: ReadonlyMap<string, ISymbolicatedStack>): ITelemetryEvent {
  const stack = ev.stackHash ? stacks.get(ev.stackHash) : undefined;
  return stack ? { ...ev, symbolicated: stack } : ev;
}

/** Executes complete MQL plans against ClickHouse with the same result shape as the memory store. */
export class ClickHouseMqlReader {
  private readonly client: ClickHouseTelemetryClient;

  private readonly readSymbolicated: TReadSymbolicated;

  constructor(client: ClickHouseTelemetryClient, readSymbolicated: TReadSymbolicated) {
    this.client = client;
    this.readSymbolicated = readSymbolicated;
  }

  async execute(plan: ITelemetryMqlExecution): Promise<TTelemetryDataset> {
    const { parsed, meta, signal } = plan;
    const where = buildWhere(plan);
    if (parsed.aggregate) {
      const compiled = TelemetryQueryCompiler.compileMqlAggregate(parsed, where, {
        rollup: meta.source === 'rollup', matchedGroups: plan.matchedGroups,
      });
      return TelemetryQueryDataset.aggregate(await this.aggregate(compiled, parsed.raw, signal), meta);
    }
    if (parsed.funnel) {
      const windowMs = Date.parse(meta.to) - Date.parse(meta.from);
      const query = TelemetryQueryCompiler.compileFunnelToClickHouse(parsed.funnel, where, windowMs);
      const result = await this.funnel({ query, where, funnel: parsed.funnel, signal });
      return TelemetryQueryDataset.funnel({ ...parsed, funnel: parsed.funnel }, result, meta);
    }
    const events = await this.events({
      projectId: plan.projectId, where, signal, limit: parsed.eventLimit ?? QUERY_DEFAULT_LIMIT, offset: 0,
    });
    return TelemetryQueryDataset.events(events, parsed.raw, meta);
  }

  async events(input: IClickHouseEventRead): Promise<ITelemetryQueryResult> {
    const { projectId, limit, offset, where, signal } = input;
    const [rows, counts] = await Promise.all([
      this.client.queryJson<IClickHouseRow>(ClickHouseSqlBuilder.selectEventsSql(where.sql, limit, offset), where.params, signal),
      this.client.queryJson<ICountRow>(`SELECT count() AS c FROM telemetry_events ${where.sql}`, where.params, signal),
    ]);
    const total = Number(counts[0]?.c ?? rows.length);
    const events = rows.map((row) => ClickHouseRowMapper.fromRow(row));
    const stackHashes = [...new Set(
      events.filter((ev) => typeof ev.attrs.stack === 'string' && ev.attrs.stack.length > 0 && ev.stackHash).map((ev) => ev.stackHash!),
    )];
    if (!projectId || stackHashes.length === 0) return { events, total, hasMore: offset + rows.length < total };
    const stacks = await this.readSymbolicated(projectId, stackHashes, signal).catch(() => {
      // fallback: raw stacks can still be resolved on read by the host.
      return new Map<string, ISymbolicatedStack>();
    });
    return {
      events: stacks.size === 0 ? events : events.map((ev) => attachSymbolicated(ev, stacks)),
      total, hasMore: offset + rows.length < total,
    };
  }

  async aggregate(compiled: IClickHouseAggregatePlan, query: string, signal?: AbortSignal): Promise<IAggregateResult> {
    const [rows, counts] = await Promise.all([
      this.client.queryJson<Record<string, unknown>>(compiled.sql, compiled.params, signal),
      this.client.queryJson<ICountRow>(compiled.countSql, compiled.params, signal),
    ]);
    return {
      kind: compiled.kind, columns: compiled.columns, rows: ClickHouseRowMapper.toAggregateRows(compiled, rows),
      totalEvents: Number(counts[0]?.c ?? 0), query,
    };
  }

  private async funnel(input: {
    readonly query: IClickHouseSqlFragment;
    readonly where: IClickHouseSqlFragment;
    readonly funnel: IQueryFunnelSpec;
    readonly signal: AbortSignal;
  }): Promise<IQueryFunnelEvaluation> {
    const { query, where, funnel, signal } = input;
    const [rows, counts] = await Promise.all([
      this.client.queryJson<Record<string, unknown>>(query.sql, query.params, signal),
      this.client.queryJson<ICountRow>(`SELECT count() AS c FROM telemetry_events ${where.sql}`, where.params, signal),
    ]);
    const groups = rows.map((row) => ({
      group: typeof row._group === 'string' || typeof row._group === 'number' ? String(row._group) : '',
      counts: funnel.steps.map((_, index) => Number(row[`_step${index + 1}`] ?? 0)),
    }));
    return { groups, totalEvents: Number(counts[0]?.c ?? 0) };
  }
}
