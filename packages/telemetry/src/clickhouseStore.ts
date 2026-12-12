import { ClickHouseTelemetryClient } from './clickhouseClient';
import type { IClickHouseHttpConfig } from './clickhouseClient';
import { ClickHouseRowMapper } from './clickhouseMapper';
import { ClickHouseMqlReader } from './clickhouseMqlReader';
import type {
  IClickHousePipelineEdgeRow,
  IClickHousePipelineStageRow,
  IClickHousePipelineSummaryRow,
  IClickHouseSymbolicatedRow,
  IClickHouseUnsymbolicatedRow,
} from './clickhouseMapper';
import { ClickHouseSqlBuilder } from './clickhouseSql';
import { TelemetryQueryError } from './errors';
import { TelemetryQueryCompiler } from './queryCompiler';
import { TelemetryQueryParser } from './queryParser';
import type { ITelemetryMqlExecution, TTelemetryDataset } from './queryMqlTypes';
import { TELEMETRY_QUERY_RETENTION } from './queryRetention';
import type { ITelemetryRetention } from './queryRetention';
import type {
  IAggregateQuery,
  IAggregateResult,
  IPipelineQuery,
  IPipelineResult,
  ISymbolicatedStack,
  ISymbolicatedStackRecord,
  ITelemetryEvent,
  ITelemetryQuery,
  ITelemetryQueryResult,
  ITelemetryStore,
  IUnsymbolicatedStack,
} from './types';

export interface IClickHouseConfig extends IClickHouseHttpConfig {
  readonly retentionDays?: number;
  readonly rollupRetentionDays?: number;
  /** Use ClickHouse async_insert=1 for server-side micro-batching (default true). */
  readonly asyncInsert?: boolean;
  /** Compress INSERT payloads with gzip via Web CompressionStream when available (default true). */
  readonly gzip?: boolean;
}

async function gzipBytes(text: string): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Zero-dependency ClickHouse HTTP telemetry store compatible with Node 22, workerd,
 * supabase/edge-runtime, and Cloudflare Workers.
 */
export class ClickHouseTelemetryStore implements ITelemetryStore {
  private readonly database: string;

  private readonly client: ClickHouseTelemetryClient;

  private readonly reader: ClickHouseMqlReader;

  private readonly asyncInsert: boolean;

  private readonly gzip: boolean;

  private migrated = false;

  readonly mqlRetention: ITelemetryRetention;

  constructor(config: IClickHouseConfig) {
    this.database = config.database ?? 'default';
    this.client = new ClickHouseTelemetryClient(config);
    this.reader = new ClickHouseMqlReader(this.client, (projectId, hashes, signal) => this.getSymbolicatedStacks(projectId, hashes, signal));
    this.mqlRetention = {
      rawDays: Math.max(1, Math.trunc(config.retentionDays ?? TELEMETRY_QUERY_RETENTION.rawDays)),
      rollupDays: Math.max(7, Math.trunc(config.rollupRetentionDays ?? TELEMETRY_QUERY_RETENTION.rollupDays)),
    };
    this.asyncInsert = config.asyncInsert ?? true;
    this.gzip = config.gzip ?? true;
  }

  /** Apply idempotent schema migrations (database + MergeTree + Bloom indexes + Rollup MV). */
  async migrate(): Promise<void> {
    if (this.migrated) return;
    if (this.database !== 'default' && /^[a-zA-Z0-9_]+$/.test(this.database)) {
      await this.client.execText({
        sql: `CREATE DATABASE IF NOT EXISTS ${this.database}`,
        databaseOverride: 'default',
      });
    }
    const statements = ClickHouseSqlBuilder.migrations({
      retentionDays: this.mqlRetention.rawDays,
      rollupRetentionDays: this.mqlRetention.rollupDays,
    });
    for (const ddl of statements) {
      await this.client.execText({ sql: ddl });
    }
    this.migrated = true;
  }

  async writeBatch(events: readonly ITelemetryEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.migrate();
    const ndjson = events.map((ev) => JSON.stringify(ClickHouseRowMapper.toRow(ev))).join('\n');
    const compressed = this.gzip ? await gzipBytes(ndjson) : null;
    const extraQuery: Record<string, string> = this.asyncInsert
      ? { async_insert: '1', wait_for_async_insert: '0' }
      : {};
    await this.client.execText({
      sql: 'INSERT INTO telemetry_events FORMAT JSONEachRow',
      body: compressed ?? ndjson,
      extraHeaders: compressed
        ? { 'Content-Encoding': 'gzip', 'Content-Type': 'application/x-ndjson' }
        : { 'Content-Type': 'application/x-ndjson' },
      extraQuery,
    });
  }

  async query(q: ITelemetryQuery): Promise<ITelemetryQueryResult> {
    await this.migrate();
    const limit = Math.max(1, Math.min(500, q.limit ?? 100));
    const offset = Math.max(0, q.offset ?? 0);
    const where = ClickHouseSqlBuilder.buildWhereClause(q);
    const signal = q.q ? AbortSignal.timeout(6_000) : undefined;
    return this.reader.events({ projectId: q.projectId, limit, offset, where, signal });
  }

  async executeMql(plan: ITelemetryMqlExecution): Promise<TTelemetryDataset> {
    await this.migrate();
    return this.reader.execute(plan);
  }

  async writeSymbolicatedStacks(records: readonly ISymbolicatedStackRecord[]): Promise<void> {
    if (records.length === 0) return;
    await this.migrate();
    const ndjson = records.map((rec) => JSON.stringify(ClickHouseRowMapper.symbolicatedToRow(rec))).join('\n');
    await this.client.execText({
      sql: 'INSERT INTO telemetry_symbolicated_stacks FORMAT JSONEachRow',
      body: ndjson,
      extraHeaders: { 'Content-Type': 'application/x-ndjson' },
    });
  }

  async getSymbolicatedStacks(
    projectId: string,
    stackHashes: readonly string[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, ISymbolicatedStack>> {
    const out = new Map<string, ISymbolicatedStack>();
    const valid = stackHashes.filter((h) => /^\d+$/.test(h)).slice(0, 200);
    if (!projectId || valid.length === 0) return out;
    await this.migrate();
    const rows = await this.client.queryJson<IClickHouseSymbolicatedRow>(
      ClickHouseSqlBuilder.selectSymbolicatedSql(),
      { project_id: projectId, hashes: `[${valid.join(',')}]` },
      signal,
    );
    for (const row of rows) {
      const sym = ClickHouseRowMapper.symbolicatedFromRow(row);
      out.set(sym.stackHash, sym);
    }
    return out;
  }

  async listUnsymbolicatedStacks(limit: number): Promise<readonly IUnsymbolicatedStack[]> {
    await this.migrate();
    const rows = await this.client.queryJson<IClickHouseUnsymbolicatedRow>(
      ClickHouseSqlBuilder.selectUnsymbolicatedSql(limit),
    );
    return rows.map((row) => ClickHouseRowMapper.unsymbolicatedFromRow(row));
  }

  async pipeline(q: IPipelineQuery): Promise<IPipelineResult> {
    await this.migrate();
    const { sql: whereSql, params } = ClickHouseSqlBuilder.buildWhereClause(q);
    const queries = ClickHouseSqlBuilder.pipelineQueries(whereSql);

    const [summaryRows, stageRows, edgeRows, routeRows] = await Promise.all([
      this.client.queryJson<IClickHousePipelineSummaryRow>(queries.summarySql, params),
      this.client.queryJson<IClickHousePipelineStageRow>(queries.stageSql, params),
      this.client.queryJson<IClickHousePipelineEdgeRow>(queries.edgeSql, params),
      this.client.queryJson<{ readonly route: string }>(queries.routeSql, params),
    ]);

    return ClickHouseRowMapper.toPipelineResult({ summaryRows, stageRows, edgeRows, routeRows });
  }

  async aggregate(q: IAggregateQuery): Promise<IAggregateResult> {
    await this.migrate();
    const parsed = TelemetryQueryParser.parse(q.q);
    if (!parsed.ok) throw new TelemetryQueryError(parsed.error, parsed.offset);

    const { sql: whereSql, params: baseParams } = ClickHouseSqlBuilder.buildWhereClause(
      { projectId: q.projectId, from: q.from, to: q.to },
      parsed.query,
    );
    const plan = TelemetryQueryCompiler.compileAggregateToClickHouse(parsed.query, whereSql, baseParams);
    return this.reader.aggregate(plan, parsed.query.raw, AbortSignal.timeout(6_000));
  }
}
