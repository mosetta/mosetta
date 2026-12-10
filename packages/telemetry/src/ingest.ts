// Architectural invariants for @mosetta/telemetry/ingest:
// - Drop-on-overload guarantee: `TelemetryIngestBuffer` caps RAM usage (`maxBufferSize`) and drops
//   overflow events rather than back-pressuring callers — telemetry MUST NEVER slow down prod traffic.
// - Anti-amplification: server requests arrive as single pre-buffered envelopes from `RequestTrace`
//   and flush asynchronously in batches to ClickHouse (or in-memory store).
// - ClickHouse storage supports both single-node tables and clustered `ON CLUSTER` / `ReplicatedMergeTree`.
export { INGEST_SECRET_HEADER, TelemetryIngestAuth } from './ingestAuth';
export type { ITelemetryIngestAuthOptions } from './ingestAuth';
export { TelemetryIngestBuffer } from './ingestBuffer';
export type { ITelemetryIngestBufferOptions } from './ingestBuffer';
export { TelemetryIngestController } from './ingestController';
export type { ITelemetryIngestOptions, ITelemetryIngestStats } from './ingestController';
export { SYMBOLICATE_SECRET_HEADER, TelemetrySymbolicationWorker } from './ingestSymbolicator';
export type { ISymbolicationWorkerOptions } from './ingestSymbolicator';
export { TelemetryTailStream } from './ingestTail';
export type { ITailStreamOptions } from './ingestTail';
export { TelemetryIngestParser } from './ingestValidation';
