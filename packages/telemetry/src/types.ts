import type { TelemetryEventToken, TTelemetryFieldsDef, TTelemetryPayloadOf } from './schema';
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

export type TTelemetryKind = 'event' | 'log' | 'metric' | 'error';

export type TTelemetryLevel = 'debug' | 'info' | 'warn' | 'error';

export type TTelemetryStage = 'edge' | 'gate' | 'route' | 'ssr' | 'action' | 'client' | 'worker';

export type TTelemetryAttrValue = string | number | boolean | null;

export type TTelemetryAttrs = Record<string, TTelemetryAttrValue>;

export interface ITelemetryTileContext {
  readonly brand?: string;
  readonly name?: string;
  readonly version?: string;
  readonly side?: string;
  readonly nodeId?: string;
}

export interface ITelemetryContext {
  readonly projectId?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly visitorHash?: string;
  readonly host?: string;
  readonly path?: string;
  readonly route?: string;
  readonly pageId?: string;
  readonly stage?: TTelemetryStage;
  readonly tile?: ITelemetryTileContext;
}

export interface ITelemetryEvent {
  readonly ts: string;
  readonly projectId: string;
  readonly traceId: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly visitorHash: string;
  readonly kind: TTelemetryKind;
  readonly level: TTelemetryLevel;
  readonly name: string;
  readonly stage: TTelemetryStage;
  readonly host: string;
  readonly route: string;
  readonly pageId: string;
  readonly path: string;
  readonly tileBrand: string;
  readonly tileName: string;
  readonly tileVersion: string;
  readonly tileSide: string;
  readonly nodeId: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly errorFingerprint: string;
  readonly message: string;
  readonly attrs: TTelemetryAttrs;
  readonly stackHash?: string;
  readonly symbolicated?: ISymbolicatedStack;
}

export interface ITelemetryEventInput {
  readonly ts?: string | number;
  readonly projectId?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly visitorHash?: string;
  readonly kind?: TTelemetryKind;
  readonly level?: TTelemetryLevel;
  readonly name: string;
  readonly stage?: TTelemetryStage;
  readonly host?: string;
  readonly route?: string;
  readonly pageId?: string;
  readonly path?: string;
  readonly tileBrand?: string;
  readonly tileName?: string;
  readonly tileVersion?: string;
  readonly tileSide?: string;
  readonly nodeId?: string;
  readonly statusCode?: number;
  readonly durationMs?: number;
  readonly errorFingerprint?: string;
  readonly message?: string;
  readonly attrs?: Record<string, unknown>;
}

/** Public telemetry handle exposed to tile code on every side (component, script, editor, server, ssr). */
export interface ITelemetry {
  readonly traceId: string;
  /** Emit a schema-declared typed telemetry event token (validates and strips undeclared fields client/server-side). */
  emit<F extends TTelemetryFieldsDef>(
    token: TelemetryEventToken<F>,
    payload: TTelemetryPayloadOf<F>,
    extra?: Partial<ITelemetryEventInput>,
  ): void;
  event(name: string, attrs?: Record<string, unknown>, extra?: Partial<ITelemetryEventInput>): void;
  log(level: TTelemetryLevel, message: string, attrs?: Record<string, unknown>, name?: string): void;
  metric(name: string, value: number, attrs?: Record<string, unknown>): void;
  error(error: unknown, attrs?: Record<string, unknown>, name?: string): void;
  child(context: ITelemetryContext): ITelemetry;
  flush?(): Promise<void>;
}

/** Minimal fire-and-forget sink passed to hosts and FactoryGate. */
export interface ITelemetrySink {
  emit(events: readonly ITelemetryEvent[]): void;
  flush?(): Promise<void>;
}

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
