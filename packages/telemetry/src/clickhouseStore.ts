import { ClickHouseRowMapper } from './clickhouseMapper';
import type {
  IClickHousePipelineEdgeRow,
  IClickHousePipelineStageRow,
  IClickHousePipelineSummaryRow,
  IClickHouseRow,
} from './clickhouseMapper';
import { ClickHouseSqlBuilder } from './clickhouseSql';
import { TelemetryQueryError, TelemetryStorageError } from './errors';
import { TelemetryQueryCompiler } from './queryCompiler';
import { TelemetryQueryParser } from './queryParser';
import type {
  IAggregateQuery,
  IAggregateResult,
  IPipelineQuery,
  IPipelineResult,
  ITelemetryEvent,
  ITelemetryQuery,
  ITelemetryQueryResult,
  ITelemetryStore,
} from './types';

export interface IClickHouseConfig {
  readonly url: string;
  readonly database?: string;
  readonly username?: string;
  readonly password?: string;
  readonly retentionDays?: number;
  readonly rollupRetentionDays?: number;
  readonly fetchImpl?: typeof fetch;
  /** Use ClickHouse async_insert=1 for server-side micro-batching (default true). */
  readonly asyncInsert?: boolean;
  /** Compress INSERT payloads with gzip via Web CompressionStream when available (default true). */
  readonly gzip?: boolean;
}

interface IClickHouseExecOptions {
  readonly sql: string;
  readonly params?: Record<string, string>;
  readonly body?: string | Uint8Array;
  readonly extraHeaders?: Record<string, string>;
  readonly extraQuery?: Record<string, string>;
  readonly databaseOverride?: string;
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
  private readonly baseUrl: string;

  private readonly database: string;

  private readonly username?: string;

  private readonly password?: string;

  private readonly retentionDays: number;

  private readonly rollupRetentionDays: number;

  private readonly fetchImpl: typeof fetch;

  private readonly asyncInsert: boolean;

  private readonly gzip: boolean;

  private migrated = false;

  constructor(config: IClickHouseConfig) {
    this.baseUrl = config.url.replace(/\/+$/, '');
    this.database = config.database ?? 'default';
    this.username = config.username;
    this.password = config.password;
    this.retentionDays = config.retentionDays ?? 14;
    this.rollupRetentionDays = config.rollupRetentionDays ?? 90;
    this.fetchImpl = (config.fetchImpl ?? fetch).bind(globalThis);
    this.asyncInsert = config.asyncInsert ?? true;
    this.gzip = config.gzip ?? true;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.username) h['X-ClickHouse-User'] = this.username;
    if (this.password) h['X-ClickHouse-Key'] = this.password;
    return h;
  }

  private buildUrl(queryParams: Record<string, string>, databaseOverride?: string): string {
    const url = new URL(`${this.baseUrl}/`);
    url.searchParams.set('database', databaseOverride ?? this.database);
    for (const [k, v] of Object.entries(queryParams)) {
      url.searchParams.set(k, v);
    }
    return url.toString();
  }

  private async execText(options: IClickHouseExecOptions): Promise<string> {
    const queryParams: Record<string, string> = { ...options.extraQuery };
    for (const [k, v] of Object.entries(options.params ?? {})) {
      queryParams[`param_${k}`] = v;
    }
    if (options.body !== undefined) {
      queryParams.query = options.sql;
    }
    const response = await this.fetchImpl(this.buildUrl(queryParams, options.databaseOverride), {
      method: 'POST',
      headers: this.headers(options.extraHeaders),
      body: options.body !== undefined ? (options.body as BodyInit) : options.sql,
    });
    const text = await response.text();
    if (!response.ok) {
      throw TelemetryStorageError.clickhouseHttp(response.status, text);
    }
    return text;
  }

  private async queryJson<T>(sql: string, params: Record<string, string> = {}): Promise<T[]> {
    const raw = await this.execText({ sql: `${sql} FORMAT JSONEachRow`, params });
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    return lines.map((line) => JSON.parse(line) as T);
  }

  /** Apply idempotent schema migrations (database + MergeTree + Bloom indexes + Rollup MV). */
  async migrate(): Promise<void> {
    if (this.migrated) return;
    if (this.database !== 'default' && /^[a-zA-Z0-9_]+$/.test(this.database)) {
      await this.execText({
        sql: `CREATE DATABASE IF NOT EXISTS ${this.database}`,
        databaseOverride: 'default',
      });
    }
    const statements = ClickHouseSqlBuilder.migrations({
      retentionDays: this.retentionDays,
      rollupRetentionDays: this.rollupRetentionDays,
    });
    for (const ddl of statements) {
      await this.execText({ sql: ddl });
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
    await this.execText({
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
    const { sql: whereSql, params } = ClickHouseSqlBuilder.buildWhereClause(q);

    const [rows, counts] = await Promise.all([
      this.queryJson<IClickHouseRow>(ClickHouseSqlBuilder.selectEventsSql(whereSql, limit, offset), params),
      this.queryJson<{ readonly c: string | number }>(`SELECT count() AS c FROM telemetry_events ${whereSql}`, params),
    ]);

    const total = Number(counts[0]?.c ?? rows.length);
    return {
      events: rows.map((row) => ClickHouseRowMapper.fromRow(row)),
      total,
      hasMore: offset + rows.length < total,
    };
  }

  async pipeline(q: IPipelineQuery): Promise<IPipelineResult> {
    await this.migrate();
    const { sql: whereSql, params } = ClickHouseSqlBuilder.buildWhereClause(q);
    const queries = ClickHouseSqlBuilder.pipelineQueries(whereSql);

    const [summaryRows, stageRows, edgeRows, routeRows] = await Promise.all([
      this.queryJson<IClickHousePipelineSummaryRow>(queries.summarySql, params),
      this.queryJson<IClickHousePipelineStageRow>(queries.stageSql, params),
      this.queryJson<IClickHousePipelineEdgeRow>(queries.edgeSql, params),
      this.queryJson<{ readonly route: string }>(queries.routeSql, params),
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
    const [rawRows, countRows] = await Promise.all([
      this.queryJson<Record<string, unknown>>(plan.sql, plan.params),
      this.queryJson<{ readonly c: string | number }>(plan.countSql, plan.params),
    ]);

    return {
      kind: plan.kind,
      columns: plan.columns,
      rows: ClickHouseRowMapper.toAggregateRows(plan, rawRows),
      totalEvents: Number(countRows[0]?.c ?? 0),
      query: parsed.query.raw,
    };
  }
}
