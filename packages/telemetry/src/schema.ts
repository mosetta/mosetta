export {
  HOST_TELEMETRY_EVENTS,
  HOST_TELEMETRY_EVENT_TOKENS,
  TelemetrySchemaCatalog,
} from './schemaCatalog';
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
} from './schemaTypes';
export { TelemetryEventToken, TelemetrySchemaValidator } from './schemaValidator';

import { TelemetrySchemaCatalog } from './schemaCatalog';
import type {
  IDescriptorWithTelemetry,
  IProjectTelemetryCatalog,
  ITelemetryEventDefinition,
  ITelemetryEventSchema,
  IValidatedAttrsResult,
  TTelemetryFieldsDef,
} from './schemaTypes';
import type { TelemetryEventToken } from './schemaValidator';
import { TelemetrySchemaValidator } from './schemaValidator';

/**
 * Define a single strongly-typed telemetry event token.
 * @deprecated Use TelemetrySchemaValidator.defineEvent(...) instead.
 */
export function defineTelemetryEvent<const F extends TTelemetryFieldsDef = Record<string, never>>(
  def: ITelemetryEventDefinition<F>,
): TelemetryEventToken<F> {
  return TelemetrySchemaValidator.defineEvent(def);
}

/**
 * Assemble an array of granular TelemetryEventTokens into a validated schema list for a tile or palette.
 * @deprecated Use TelemetrySchemaValidator.defineEvents(...) instead.
 */
export function defineTelemetryEvents(
  events: readonly TelemetryEventToken<TTelemetryFieldsDef>[],
): readonly TelemetryEventToken<TTelemetryFieldsDef>[] {
  return TelemetrySchemaValidator.defineEvents(events);
}

/**
 * Convert exported telemetry event tokens or plain schemas into JSON-serializable ITelemetryEventSchema[].
 * @deprecated Use TelemetrySchemaValidator.serializeEvents(...) instead.
 */
export function serializeTelemetryEvents(input: unknown): ITelemetryEventSchema[] {
  return TelemetrySchemaValidator.serializeEvents(input);
}

/**
 * Validate and sanitize an attrs object against a declared ITelemetryEventSchema.
 * @deprecated Use TelemetrySchemaValidator.validateEventAttrs(...) instead.
 */
export function validateEventAttrs(
  schema: ITelemetryEventSchema,
  raw: Record<string, unknown> | undefined | null,
): IValidatedAttrsResult {
  return TelemetrySchemaValidator.validateEventAttrs(schema, raw);
}

/**
 * Assemble a project's complete event schema catalog from built-in host events plus palette descriptors.
 * @deprecated Use TelemetrySchemaCatalog.build(...) instead.
 */
export function buildProjectTelemetryCatalog(
  projectId: string,
  descriptors: readonly IDescriptorWithTelemetry[],
): IProjectTelemetryCatalog {
  return TelemetrySchemaCatalog.build(projectId, descriptors);
}
