import type { ITelemetryEvent, ITelemetryEventInput, TTelemetryKind, TTelemetryLevel, TTelemetryStage } from '@mosetta/telemetry-core';
export type {
  ITelemetry,
  ITelemetryContext,
  ITelemetryEvent,
  ITelemetryEventInput,
  ITelemetrySink,
  ITelemetryTileContext,
  TTelemetryAttrValue,
  TTelemetryAttrs,
  TTelemetryKind,
  TTelemetryLevel,
  TTelemetryStage,
} from '@mosetta/telemetry-core';
import type { ITelemetryMqlExecution, TTelemetryDataset } from './queryMqlTypes';
import type { ITelemetryRetention } from './queryRetention';
import type {
  ISymbolicatedStack,
  ISymbolicatedStackRecord,
  IUnsymbolicatedStack,
} from './symbolicateTypes';

export type {
  ISourceContextLine,
  ISymbolicateRequestItem,
  ISymbolicateResponseItem,
  ISymbolicatedFrame,
  ISymbolicatedStack,
  ISymbolicatedStackRecord,
  IUnsymbolicatedStack,
  TSymbolicationStatus,
} from './symbolicateTypes';

export interface ITelemetryAttrFilter {
  readonly key: string;
  readonly value: string;
}

export interface ITelemetryQuery {
  readonly projectId: string;
  readonly from?: string;
  readonly to?: string;
  /** Optional one-line query expression (e.g. `level=error route=/product/* productId=sku-*`). */
  readonly q?: string;
  readonly traceId?: string;
  readonly route?: string;
  readonly name?: string;
  readonly stage?: TTelemetryStage;
  readonly kind?: TTelemetryKind;
  readonly level?: TTelemetryLevel;
  readonly tileName?: string;
  readonly errorFingerprint?: string;
  readonly search?: string;
  readonly attrFilters?: readonly ITelemetryAttrFilter[];
  readonly limit?: number;
  readonly offset?: number;
}

export interface ITelemetryQueryResult {
  readonly events: readonly ITelemetryEvent[];
  readonly total: number;
  readonly hasMore: boolean;
}

export interface IPipelineQuery {
  readonly projectId: string;
  readonly from?: string;
  readonly to?: string;
  /** Optional one-line filter expression (pipe aggregation part, if present, is ignored for pipeline). */
  readonly q?: string;
  readonly route?: string;
  readonly attrFilters?: readonly ITelemetryAttrFilter[];
}

export interface IAggregateQuery {
  readonly projectId: string;
  readonly from?: string;
  readonly to?: string;
  readonly q: string;
}

export interface IAggregateColumn {
  readonly key: string;
  readonly label: string;
  readonly role: 'time' | 'group' | 'metric';
  readonly unit?: 'ms' | 'count' | 'percent';
}

export interface IAggregateResult {
  readonly kind: 'scalar' | 'table' | 'timeseries';
  readonly columns: readonly IAggregateColumn[];
  readonly rows: ReadonlyArray<Record<string, string | number>>;
  readonly totalEvents: number;
  readonly query: string;
}

export interface IPipelineStageNode {
  readonly name: string;
  readonly stage: TTelemetryStage;
  readonly traces: number;
  readonly visitors: number;
  readonly events: number;
  readonly errors: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly shareOfRoot: number;
}

export interface IPipelineEdge {
  readonly from: string;
  readonly to: string;
  readonly traces: number;
  readonly errors: number;
}

export interface IPipelineResult {
  readonly rootTraces: number;
  readonly rootVisitors: number;
  readonly totalEvents: number;
  readonly totalErrors: number;
  readonly routes: readonly string[];
  readonly nodes: readonly IPipelineStageNode[];
  readonly edges: readonly IPipelineEdge[];
}

export type TTelemetryListener = (events: readonly ITelemetryEvent[]) => void;

export interface ITelemetryStore {
  writeBatch(events: readonly ITelemetryEvent[]): Promise<void>;
  query(query: ITelemetryQuery): Promise<ITelemetryQueryResult>;
  pipeline(query: IPipelineQuery): Promise<IPipelineResult>;
  aggregate(query: IAggregateQuery): Promise<IAggregateResult>;
  executeMql?(plan: ITelemetryMqlExecution): Promise<TTelemetryDataset>;
  readonly mqlRetention?: ITelemetryRetention;
  writeSymbolicatedStacks?(records: readonly ISymbolicatedStackRecord[]): Promise<void>;
  getSymbolicatedStacks?(projectId: string, stackHashes: readonly string[]): Promise<ReadonlyMap<string, ISymbolicatedStack>>;
  listUnsymbolicatedStacks?(limit: number): Promise<readonly IUnsymbolicatedStack[]>;
  subscribe?(projectId: string, listener: TTelemetryListener): () => void;
  close?(): Promise<void>;
}

export interface IIngestTokenPayload {
  readonly projectId: string;
  readonly traceId: string;
  readonly route?: string;
  readonly pageId?: string;
  readonly visitorHash?: string;
  readonly exp: number;
}

export interface IClientTelemetryConfig {
  readonly ingestUrl: string;
  readonly ingestToken: string;
  readonly traceId: string;
  readonly projectId?: string;
  readonly route?: string;
  readonly pageId?: string;
  readonly host?: string;
  readonly path?: string;
}

export interface ITelemetryBatchRequest {
  readonly token?: string;
  readonly events: readonly ITelemetryEventInput[];
}

export interface ITelemetryBatchResult {
  readonly accepted: number;
  readonly dropped: number;
}
