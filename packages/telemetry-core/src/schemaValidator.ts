import { Errors } from '@mosetta/core';
import { TelemetryIngestError } from './errors';
import { TelemetrySanitizer } from './sanitize';
import { TELEMETRY_EVENT_NAME_RE } from './schemaTypes';
import type {
  ITelemetryEventDefinition,
  ITelemetryEventSchema,
  ITelemetryFieldSchema,
  IValidatedAttrsResult,
  TTelemetryFieldSpec,
  TTelemetryFieldsDef,
} from './schemaTypes';
import type { TTelemetryAttrValue, TTelemetryAttrs, TTelemetryKind, TTelemetryStage } from './types';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function serializeEnumField(key: string, spec: Extract<TTelemetryFieldSpec, { readonly type: 'enum' }>): ITelemetryFieldSchema {
  if (!Array.isArray(spec.values) || spec.values.length === 0) {
    throw TelemetryIngestError.invalidSchema(`Telemetry enum field "${key}" must declare at least one allowed value`);
  }
  const cleanValues = [...new Set(spec.values.map((v) => String(v).trim()).filter(Boolean))];
  if (cleanValues.length === 0) {
    throw TelemetryIngestError.invalidSchema(`Telemetry enum field "${key}" must declare non-empty string values`);
  }
  return {
    type: 'enum',
    values: cleanValues,
    ...(spec.required ? { required: true } : {}),
    ...(spec.description ? { description: spec.description } : {}),
  };
}

function serializeFieldSpec(key: string, spec: TTelemetryFieldSpec): ITelemetryFieldSchema {
  if (!TelemetrySanitizer.isValidAttrKey(key)) {
    throw TelemetryIngestError.invalidSchema(`Invalid telemetry field name "${key}"`);
  }
  const common = {
    ...(spec.required ? { required: true } : {}),
    ...(spec.description ? { description: spec.description } : {}),
  };
  switch (spec.type) {
    case 'enum':
      return serializeEnumField(key, spec);
    case 'number':
      return { type: 'number', ...common, ...(spec.unit ? { unit: spec.unit } : {}) };
    case 'string':
      return {
        type: 'string',
        ...common,
        ...(spec.maxLength && spec.maxLength > 0 ? { maxLength: Math.min(512, Math.floor(spec.maxLength)) } : {}),
      };
    case 'id':
    case 'boolean':
    case 'date':
      return { type: spec.type, ...common };
    default:
      return Errors.assertNever(spec, 'serializeFieldSpec');
  }
}

function coercePrimitiveText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return '';
}

type TCoercedField = { readonly ok: true; readonly value: TTelemetryAttrValue } | { readonly ok: false };

function coerceNumberField(val: unknown): TCoercedField {
  const num = typeof val === 'number' ? val : (typeof val === 'string' && val.trim() !== '' ? Number(val) : NaN);
  return Number.isFinite(num) ? { ok: true, value: num } : { ok: false };
}

function coerceBooleanField(val: unknown): TCoercedField {
  if (typeof val === 'boolean') return { ok: true, value: val };
  if (val === 'true' || val === 'false') return { ok: true, value: val === 'true' };
  return { ok: false };
}

function coerceEnumField(field: ITelemetryFieldSchema, val: unknown): TCoercedField {
  const text = coercePrimitiveText(val);
  return text && field.values?.includes(text) ? { ok: true, value: text } : { ok: false };
}

function coerceDateField(val: unknown): TCoercedField {
  const text = typeof val === 'string' ? val.trim() : '';
  return text && ISO_DATE_RE.test(text) ? { ok: true, value: text } : { ok: false };
}

function coerceIdField(val: unknown): TCoercedField {
  const text = typeof val === 'string'
    ? TelemetrySanitizer.redactText(val, 128)
    : typeof val === 'number'
      ? String(val)
      : '';
  return text ? { ok: true, value: text } : { ok: false };
}

function coerceStringField(field: ITelemetryFieldSchema, val: unknown): TCoercedField {
  const maxLen = field.maxLength && field.maxLength > 0 ? Math.min(512, field.maxLength) : 512;
  const text = typeof val === 'string'
    ? TelemetrySanitizer.redactText(val, maxLen)
    : coercePrimitiveText(val);
  return text ? { ok: true, value: text } : { ok: false };
}

function coerceFieldValue(field: ITelemetryFieldSchema, val: unknown): TCoercedField {
  switch (field.type) {
    case 'number':
      return coerceNumberField(val);
    case 'boolean':
      return coerceBooleanField(val);
    case 'enum':
      return coerceEnumField(field, val);
    case 'date':
      return coerceDateField(val);
    case 'id':
      return coerceIdField(val);
    case 'string':
      return coerceStringField(field, val);
    default:
      return Errors.assertNever(field.type, 'coerceFieldValue');
  }
}

function isPlainEventSchema(item: unknown): item is ITelemetryEventSchema {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as Partial<ITelemetryEventSchema>;
  return typeof candidate.name === 'string' && Boolean(candidate.fields) && typeof candidate.fields === 'object';
}

/**
 * Granular typed telemetry event token (mirroring ServerActionToken).
 * Declare one per event, export via defineTelemetryEvents([...]), and emit with telemetry.emit(token, payload).
 */
export class TelemetryEventToken<F extends TTelemetryFieldsDef = TTelemetryFieldsDef> {
  readonly name: string;

  readonly description?: string;

  readonly kind: TTelemetryKind;

  readonly stage?: TTelemetryStage;

  readonly fields: F;

  readonly schema: ITelemetryEventSchema;

  constructor(def: ITelemetryEventDefinition<F>) {
    const cleanName = def.name.trim();
    if (!TELEMETRY_EVENT_NAME_RE.test(cleanName)) {
      throw TelemetryIngestError.invalidSchema(`Invalid telemetry event name "${def.name}"`);
    }
    this.name = cleanName;
    this.description = def.description?.trim() || undefined;
    this.kind = def.kind ?? 'event';
    this.stage = def.stage;
    this.fields = (def.fields ?? {}) as F;

    const serializedFields: Record<string, ITelemetryFieldSchema> = {};
    for (const [k, spec] of Object.entries(this.fields)) {
      serializedFields[k] = serializeFieldSpec(k, spec);
    }
    this.schema = {
      name: this.name,
      ...(this.description ? { description: this.description } : {}),
      kind: this.kind,
      ...(this.stage ? { stage: this.stage } : {}),
      fields: serializedFields,
    };
  }

  toJSON(): ITelemetryEventSchema {
    return this.schema;
  }
}

/** Defines, serializes, and soft-strict validates telemetry event schemas and attributes. */
export class TelemetrySchemaValidator {
  static defineEvent<const F extends TTelemetryFieldsDef = Record<string, never>>(
    def: ITelemetryEventDefinition<F>,
  ): TelemetryEventToken<F> {
    return new TelemetryEventToken(def);
  }

  static defineEvents(
    events: readonly TelemetryEventToken<TTelemetryFieldsDef>[],
  ): readonly TelemetryEventToken<TTelemetryFieldsDef>[] {
    const seen = new Set<string>();
    for (const token of events) {
      if (!(token instanceof TelemetryEventToken)) {
        throw TelemetryIngestError.invalidSchema('defineTelemetryEvents expects an array of TelemetryEventToken instances');
      }
      if (seen.has(token.name)) {
        throw TelemetryIngestError.invalidSchema(`Duplicate telemetry event "${token.name}" in defineTelemetryEvents`);
      }
      seen.add(token.name);
    }
    return Object.freeze([...events]);
  }

  static serializeEvents(input: unknown): ITelemetryEventSchema[] {
    if (!Array.isArray(input)) return [];
    const seen = new Set<string>();
    const out: ITelemetryEventSchema[] = [];
    for (const item of input) {
      const schema = item instanceof TelemetryEventToken
        ? item.schema
        : isPlainEventSchema(item)
          ? item
          : null;
      if (!schema || !TELEMETRY_EVENT_NAME_RE.test(schema.name) || seen.has(schema.name)) continue;
      seen.add(schema.name);
      out.push(schema);
    }
    return out;
  }

  static validateEventAttrs(
    schema: ITelemetryEventSchema,
    raw: Record<string, unknown> | undefined | null,
  ): IValidatedAttrsResult {
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const attrs: TTelemetryAttrs = {};
    const droppedKeys: string[] = [];
    const missingRequired: string[] = [];

    for (const key of Object.keys(input)) {
      if (!(key in schema.fields)) droppedKeys.push(key);
    }

    for (const [key, field] of Object.entries(schema.fields)) {
      const val = input[key];
      if (val === undefined || val === null || val === '') {
        if (field.required) missingRequired.push(key);
        continue;
      }
      const coerced = coerceFieldValue(field, val);
      if (coerced.ok) {
        attrs[key] = coerced.value;
      } else {
        droppedKeys.push(key);
        if (field.required) missingRequired.push(key);
      }
    }

    return { attrs, droppedKeys, missingRequired };
  }
}
