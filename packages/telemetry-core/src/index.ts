/**
 * @doc Portable telemetry events and tracing
 *
 * Pass a sink to `RequestTrace.finish` to emit a single batch for the request. The sink owns
 * delivery. The emitter has no dependency on storage, network transports or a user interface.
 */
export * from './types';
export * from './errors';
export * from './symbolicatedStack';
export * from './schemaTypes';
export { TelemetryEventToken, TelemetrySchemaValidator } from './schemaValidator';
export { TraceIdGenerator } from './uuidv7';
export * from './sanitize';
export * from './requestTrace';
