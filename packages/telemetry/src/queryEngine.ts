import { AppError } from '@mosetta/core';
import { TelemetryQueryDataset } from './queryDataset';
import { TelemetryQueryError, TelemetryQueryLimitError } from './errors';
import { TelemetryQueryComparison } from './queryComparison';
import { TelemetryQueryLegacyReader } from './queryLegacyReader';
import { QUERY_MAX_BATCH_SIZE } from './queryMqlTypes';
import type {
  ITelemetryMqlBatchItem,
  ITelemetryMqlBatchRequest,
  ITelemetryMqlBatchResult,
  ITelemetryMqlExecution,
  ITelemetryMqlItemError,
  ITelemetryMqlPreparedBatch,
  ITelemetryMqlQuery,
  TTelemetryDataset,
  TTelemetryMqlBatchEntry,
} from './queryMqlTypes';
import { TelemetryQueryParser } from './queryParser';
import { TELEMETRY_QUERY_RETENTION, TelemetryQueryRetention } from './queryRetention';
import type { ITelemetryRetention } from './queryRetention';
import type { IAggregateQuery, IAggregateResult, ITelemetryQuery, ITelemetryQueryResult } from './types';

const QUERY_BATCH_CONCURRENCY = 3;
const QUERY_BATCH_BUDGET_MS = 12_000;

export interface ITelemetryMqlReader {
  query(query: ITelemetryQuery): Promise<ITelemetryQueryResult>;
  aggregate(query: IAggregateQuery): Promise<IAggregateResult>;
  queryBatch?(request: ITelemetryMqlBatchRequest): Promise<ITelemetryMqlBatchResult>;
  executeMql?(plan: ITelemetryMqlExecution): Promise<TTelemetryDataset>;
  readonly mqlRetention?: ITelemetryRetention;
}

interface IExecuteContext {
  readonly projectId: string;
  readonly nowMs: number;
  readonly signal: AbortSignal;
}

function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TelemetryQueryError('Expected a query object');
  }
  return value as Record<string, unknown>;
}

function readQuery(value: Record<string, unknown>): ITelemetryMqlQuery {
  const { q, from, to } = value;
  if (typeof q !== 'string') throw new TelemetryQueryError('"q" must be a string');
  if (from !== undefined && typeof from !== 'string') throw new TelemetryQueryError('"from" must be a string');
  if (to !== undefined && typeof to !== 'string') throw new TelemetryQueryError('"to" must be a string');
  return { q, ...(typeof from === 'string' ? { from } : {}), ...(typeof to === 'string' ? { to } : {}) };
}

function readBatch(value: unknown): ITelemetryMqlBatchItem[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > QUERY_MAX_BATCH_SIZE) {
    throw new TelemetryQueryError(`Provide between 1 and ${QUERY_MAX_BATCH_SIZE} queries per batch`);
  }
  const ids = new Set<string>();
  return value.map((item) => {
    const query = readObject(item);
    const id = query.id;
    if (typeof id !== 'string' || id.trim().length === 0 || id.length > 96 || ids.has(id)) {
      throw new TelemetryQueryError('Each batch item requires a unique "id" of 1–96 characters');
    }
    ids.add(id);
    return { id, ...readQuery(query) };
  });
}

function queryError(caught: unknown, signal: AbortSignal): ITelemetryMqlItemError {
  if (AppError.isAppError<TelemetryQueryError>(caught, 'INVALID_QUERY')) {
    return { code: 'INVALID_QUERY', message: caught.message, offset: caught.offset };
  }
  if (AppError.isAppError<TelemetryQueryLimitError>(caught, 'QUERY_LIMIT_EXCEEDED')) {
    return { code: 'QUERY_LIMIT_EXCEEDED', message: caught.message };
  }
  if (signal.aborted) {
    return { code: 'QUERY_LIMIT_EXCEEDED', message: new TelemetryQueryLimitError().message };
  }
  return { code: 'TELEMETRY_BACKEND_ERROR', message: 'Telemetry query backend failed' };
}

async function runPeriod(reader: ITelemetryMqlReader, plan: ITelemetryMqlExecution): Promise<TTelemetryDataset> {
  if (plan.signal.aborted) throw new TelemetryQueryLimitError();
  if (plan.meta.source === 'unavailable' || plan.meta.from === plan.meta.to) {
    return TelemetryQueryDataset.empty(plan.parsed, plan.meta);
  }
  return reader.executeMql ? reader.executeMql(plan) : TelemetryQueryLegacyReader.execute(reader, plan);
}

async function execute(reader: ITelemetryMqlReader, query: ITelemetryMqlQuery, context: IExecuteContext): Promise<TTelemetryDataset> {
  const { projectId, nowMs, signal } = context;
  const result = TelemetryQueryParser.parse(query.q, { nowMs });
  if (!result.ok) throw new TelemetryQueryError(result.error, result.offset);
  const resolved = TelemetryQueryRetention.resolveBounds(result.query, query, nowMs);
  const retention = reader.mqlRetention ?? TELEMETRY_QUERY_RETENTION;
  const meta = TelemetryQueryRetention.resolveSource(resolved, nowMs, retention);
  const current = await runPeriod(reader, { projectId, parsed: resolved.parsed, meta, signal });
  const compare = resolved.parsed.aggregate?.compare;
  if (!compare || current.kind === 'events' || current.rows.length === 0) return current;

  const { fromMs, toMs } = resolved.bounds;
  const shift = TelemetryQueryComparison.shiftMs(compare, toMs - fromMs);
  const previous = {
    parsed: TelemetryQueryComparison.shiftedQuery(resolved.parsed, shift),
    bounds: { fromMs: fromMs - shift, toMs: toMs - shift },
  };
  const previousMeta = TelemetryQueryRetention.resolveSource(previous, nowMs, retention);
  const dimensions = TelemetryQueryComparison.dimensionKeys(current);
  const keys = new Set(current.rows.map((row) => TelemetryQueryComparison.groupKey(row, dimensions)));
  const baseline = await runPeriod(reader, {
    projectId, parsed: previous.parsed, meta: previousMeta, signal,
    matchedGroups: { bucketShiftMs: shift, keys },
  });
  return TelemetryQueryComparison.merge(current, baseline);
}

async function executeItem(
  reader: ITelemetryMqlReader,
  query: ITelemetryMqlBatchItem,
  context: IExecuteContext,
): Promise<TTelemetryMqlBatchEntry> {
  try {
    return { id: query.id, dataset: await execute(reader, query, context) };
  } catch (caught) {
    // fallback: a failed widget carries a public error without dropping the remaining datasets.
    return { id: query.id, error: queryError(caught, context.signal) };
  }
}

/** Entry point used by the host and the ingest transport for all MQL datasets. */
export class TelemetryQueryEngine {
  static parseBatch(body: unknown): ITelemetryMqlPreparedBatch {
    const payload = readObject(body);
    if (!Object.hasOwn(payload, 'queries')) {
      return { queries: [{ id: 'query', ...readQuery(payload) }], single: true };
    }
    if (Object.hasOwn(payload, 'q')) throw new TelemetryQueryError('Provide "q" or "queries"');
    return { queries: readBatch(payload.queries), single: false };
  }

  static async runBatch(
    reader: ITelemetryMqlReader,
    request: ITelemetryMqlBatchRequest,
  ): Promise<ITelemetryMqlBatchResult> {
    if (!request.projectId.trim()) throw new TelemetryQueryError('A project is required to query telemetry');
    const queries = readBatch(request.queries);
    if (reader.queryBatch) return reader.queryBatch({ ...request, queries });
    const deadline = AbortSignal.timeout(QUERY_BATCH_BUDGET_MS);
    const context: IExecuteContext = {
      projectId: request.projectId,
      nowMs: request.nowMs ?? Date.now(),
      signal: request.signal ? AbortSignal.any([request.signal, deadline]) : deadline,
    };
    const results: TTelemetryMqlBatchEntry[] = [];
    for (let start = 0; start < queries.length; start += QUERY_BATCH_CONCURRENCY) {
      const wave = queries.slice(start, start + QUERY_BATCH_CONCURRENCY);
      results.push(...await Promise.all(wave.map((query) => executeItem(reader, query, context))));
    }
    return { results };
  }
}
