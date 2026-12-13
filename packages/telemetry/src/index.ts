/**
 * @doc Telemetry and end-to-end tracing
 *
 * Portable structured telemetry and distributed tracing for Mosetta hosts, server actions, and
 * browser clients. Every trace carries a time-sortable `UUIDv7` `traceId` (via `TraceIdGenerator`
 * and the `x-mosetta-trace-id` header) tying edge, gate, route, SSR, action, and client stages
 * into a unified `ITelemetryEvent` schema.
 *
 * Browser ingestion uses stateless HMAC-signed `ingestToken` payloads (30-minute TTL, verified
 * without any database lookup) and `navigator.sendBeacon` batching. Payload bounds are enforced
 * on both client and ingest sides (`<= 32 KB` browser request body, `<= 32` attribute keys, and
 * `<= 4 KB` serialized attributes per event), while `TelemetrySanitizer` redacts sensitive keys
 * and inline secrets (`sk-*`, `Bearer`, `msi_*`, `msa_*`) before emission or storage.
 */
export {
  TelemetryError,
  TelemetryIngestError,
  TelemetryQueryError,
  TelemetryStorageError,
} from './errors';
export type {
  ITelemetryIngestErrorOptions,
  ITelemetryStorageErrorOptions,
  TTelemetryIngestErrorCode,
  TTelemetryStorageErrorCode,
} from './errors';
export type {
  IAggregateColumn,
  IAggregateQuery,
  IAggregateResult,
  IClientTelemetryConfig,
  IIngestTokenPayload,
  IPipelineEdge,
  IPipelineQuery,
  IPipelineResult,
  IPipelineStageNode,
  ISourceContextLine,
  ISymbolicateRequestItem,
  ISymbolicateResponseItem,
  ISymbolicatedFrame,
  ISymbolicatedStack,
  ISymbolicatedStackRecord,
  ITelemetry,
  ITelemetryAttrFilter,
  ITelemetryBatchRequest,
  ITelemetryBatchResult,
  ITelemetryContext,
  ITelemetryEvent,
  ITelemetryEventInput,
  ITelemetryQuery,
  ITelemetryQueryResult,
  ITelemetrySink,
  ITelemetryStore,
  ITelemetryTileContext,
  IUnsymbolicatedStack,
  TSymbolicationStatus,
  TTelemetryAttrValue,
  TTelemetryAttrs,
  TTelemetryKind,
  TTelemetryLevel,
  TTelemetryListener,
  TTelemetryStage,
} from './types';
export { TraceIdGenerator } from '@mosetta/telemetry-core';
export {
  TELEMETRY_MAX_ATTR_BYTES,
  TELEMETRY_MAX_ATTR_KEYS,
  TELEMETRY_MAX_ATTR_STRING,
  TELEMETRY_MAX_MESSAGE,
  TELEMETRY_MAX_NAME,
  TelemetrySanitizer,
} from '@mosetta/telemetry-core';
export type { IErrorFingerprintParts, IExtractedErrorInfo } from '@mosetta/telemetry-core';
export {
  NOOP_TELEMETRY,
  RequestTrace,
  TRACE_ID_HEADER,
  TelemetryHandle,
} from '@mosetta/telemetry-core';
export type { TRequestTraceErrorArgs, TTelemetryLogArgs } from '@mosetta/telemetry-core';
export {
  HOST_TELEMETRY_EVENTS,
  HOST_TELEMETRY_EVENT_TOKENS,
  TelemetryEventToken,
  TelemetrySchemaCatalog,
  TelemetrySchemaValidator,
} from './schema';
export type {
  IDescriptorWithTelemetry,
  IProjectTelemetryCatalog,
  ITelemetryBooleanField,
  ITelemetryCatalogGroup,
  ITelemetryDateField,
  ITelemetryEnumField,
  ITelemetryEventDefinition,
  ITelemetryEventSchema,
  ITelemetryFieldSchema,
  ITelemetryIdField,
  ITelemetryNumberField,
  ITelemetryStringField,
  IValidatedAttrsResult,
  TTelemetryFieldSpec,
  TTelemetryFieldType,
  TTelemetryFieldsDef,
  TTelemetryPayloadOf,
} from './schema';
