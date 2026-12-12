import type { IParsedTelemetryQuery } from './queryTypes';
import type { IAggregateColumn, ITelemetryEvent } from './types';

export const QUERY_MAX_BATCH_SIZE = 12;

export interface ITelemetryMqlQuery {
  readonly q: string;
  readonly from?: string;
  readonly to?: string;
}

export interface ITelemetryMqlBatchItem extends ITelemetryMqlQuery {
  readonly id: string;
}

export type TTelemetryQuerySource = 'raw' | 'rollup' | 'unavailable';

export interface ITelemetryDatasetMeta {
  readonly source: TTelemetryQuerySource;
  readonly from: string;
  readonly to: string;
  readonly warnings: readonly string[];
  readonly previous?: Omit<ITelemetryDatasetMeta, 'previous'>;
}

export type TTelemetryMetricComparison = Readonly<Record<string, number | null>>;
export type TTelemetryDatasetCell = string | number | null | TTelemetryMetricComparison;

export interface ITelemetryDatasetRow extends Readonly<Record<string, TTelemetryDatasetCell | undefined>> {
  readonly prev?: TTelemetryMetricComparison;
  readonly delta?: TTelemetryMetricComparison;
  readonly deltaPct?: TTelemetryMetricComparison;
}

interface ITelemetryDatasetBase {
  readonly columns: readonly IAggregateColumn[];
  readonly totalEvents: number;
  readonly query: string;
  readonly meta: ITelemetryDatasetMeta;
}

export type TTelemetryDataset = ITelemetryDatasetBase & (
  | { readonly kind: 'events'; readonly rows: readonly ITelemetryEvent[]; readonly hasMore: boolean }
  | { readonly kind: 'kpi' | 'table' | 'timeseries' | 'funnel'; readonly rows: readonly ITelemetryDatasetRow[] }
);

export interface ITelemetryMqlItemError {
  readonly code: 'INVALID_QUERY' | 'QUERY_LIMIT_EXCEEDED' | 'TELEMETRY_BACKEND_ERROR';
  readonly message: string;
  readonly offset?: number;
}

export type TTelemetryMqlBatchEntry
  = | { readonly id: string; readonly dataset: TTelemetryDataset }
    | { readonly id: string; readonly error: ITelemetryMqlItemError };

export interface ITelemetryMqlBatchResult {
  readonly results: readonly TTelemetryMqlBatchEntry[];
}

export interface ITelemetryMqlBatchRequest {
  readonly projectId: string;
  readonly queries: readonly ITelemetryMqlBatchItem[];
  readonly nowMs?: number;
  readonly signal?: AbortSignal;
}

export interface ITelemetryMqlPreparedBatch {
  readonly queries: readonly ITelemetryMqlBatchItem[];
  readonly single: boolean;
}

export interface IQueryMatchedGroups {
  readonly bucketShiftMs: number;
  readonly keys: ReadonlySet<string>;
}

export interface IQueryAggregateSqlOptions {
  readonly rollup?: boolean;
  readonly matchedGroups?: IQueryMatchedGroups;
}

export interface ITelemetryMqlExecution {
  readonly projectId: string;
  readonly parsed: IParsedTelemetryQuery;
  readonly meta: ITelemetryDatasetMeta;
  readonly matchedGroups?: IQueryMatchedGroups;
  readonly signal: AbortSignal;
}
