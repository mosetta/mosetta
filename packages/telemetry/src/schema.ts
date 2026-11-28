import { isValidAttrKey, redactText } from './sanitize';
import type { TTelemetryAttrs, TTelemetryKind, TTelemetryStage } from './types';

export type TTelemetryFieldType = 'id' | 'string' | 'enum' | 'number' | 'boolean' | 'date';

export interface ITelemetryIdField {
  readonly type: 'id';
  readonly required?: boolean;
  readonly description?: string;
}

export interface ITelemetryStringField {
  readonly type: 'string';
  readonly required?: boolean;
  readonly description?: string;
  readonly maxLength?: number;
}

export interface ITelemetryEnumField<TValues extends readonly [string, ...string[]] = readonly [string, ...string[]]> {
  readonly type: 'enum';
  readonly values: TValues;
  readonly required?: boolean;
  readonly description?: string;
}

export interface ITelemetryNumberField {
  readonly type: 'number';
  readonly required?: boolean;
  readonly description?: string;
  readonly unit?: string;
}

export interface ITelemetryBooleanField {
  readonly type: 'boolean';
  readonly required?: boolean;
  readonly description?: string;
}

export interface ITelemetryDateField {
  readonly type: 'date';
  readonly required?: boolean;
  readonly description?: string;
}

export type TTelemetryFieldSpec
  = | ITelemetryIdField
    | ITelemetryStringField
    | ITelemetryEnumField
    | ITelemetryNumberField
    | ITelemetryBooleanField
    | ITelemetryDateField;

export type TTelemetryFieldsDef = Record<string, TTelemetryFieldSpec>;

type TFieldJsType<S extends TTelemetryFieldSpec> = S extends ITelemetryEnumField<infer V>
  ? V[number]
  : S extends ITelemetryNumberField
    ? number
    : S extends ITelemetryBooleanField
      ? boolean
      : string;

type TRequiredKeys<F extends TTelemetryFieldsDef> = {
  [K in keyof F]: F[K]['required'] extends true ? K : never;
}[keyof F];

type TOptionalKeys<F extends TTelemetryFieldsDef> = Exclude<keyof F, TRequiredKeys<F>>;

/** Strongly-typed payload inferred from a TelemetryEventToken's field definitions. */
export type TTelemetryPayloadOf<F extends TTelemetryFieldsDef> = {
  readonly [K in TRequiredKeys<F>]: TFieldJsType<F[K]>;
} & {
  readonly [K in TOptionalKeys<F>]?: TFieldJsType<F[K]>;
};

export interface ITelemetryFieldSchema {
  readonly type: TTelemetryFieldType;
  readonly required?: boolean;
  readonly description?: string;
  readonly values?: readonly string[];
  readonly unit?: string;
  readonly maxLength?: number;
}

export interface ITelemetryEventSchema {
  readonly name: string;
  readonly description?: string;
  readonly kind?: TTelemetryKind;
  readonly stage?: TTelemetryStage;
  readonly fields: Readonly<Record<string, ITelemetryFieldSchema>>;
}

export interface ITelemetryEventDefinition<F extends TTelemetryFieldsDef = TTelemetryFieldsDef> {
  readonly name: string;
  readonly description?: string;
  readonly kind?: TTelemetryKind;
  readonly stage?: TTelemetryStage;
  readonly fields?: F;
}

const EVENT_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._:-]{0,95}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function serializeField(key: string, spec: TTelemetryFieldSpec): ITelemetryFieldSchema {
  if (!isValidAttrKey(key)) {
    throw new Error(`Invalid telemetry field name "${key}"`);
  }
  if (spec.type === 'enum') {
    if (!Array.isArray(spec.values) || spec.values.length === 0) {
      throw new Error(`Telemetry enum field "${key}" must declare at least one allowed value`);
    }
    const cleanValues = [...new Set(spec.values.map((v) => String(v).trim()).filter(Boolean))];
    if (cleanValues.length === 0) {
      throw new Error(`Telemetry enum field "${key}" must declare non-empty string values`);
    }
    return {
      type: 'enum',
      values: cleanValues,
      ...(spec.required ? { required: true } : {}),
      ...(spec.description ? { description: spec.description } : {}),
    };
  }
  if (spec.type === 'number') {
    return {
      type: 'number',
      ...(spec.required ? { required: true } : {}),
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.unit ? { unit: spec.unit } : {}),
    };
  }
  if (spec.type === 'string') {
    return {
      type: 'string',
      ...(spec.required ? { required: true } : {}),
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.maxLength && spec.maxLength > 0 ? { maxLength: Math.min(512, Math.floor(spec.maxLength)) } : {}),
    };
  }
  return {
    type: spec.type,
    ...(spec.required ? { required: true } : {}),
    ...(spec.description ? { description: spec.description } : {}),
  };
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
    if (!EVENT_NAME_RE.test(cleanName)) {
      throw new Error(`Invalid telemetry event name "${def.name}"`);
    }
    this.name = cleanName;
    this.description = def.description?.trim() || undefined;
    this.kind = def.kind ?? 'event';
    this.stage = def.stage;
    this.fields = (def.fields ?? {}) as F;

    const serializedFields: Record<string, ITelemetryFieldSchema> = {};
    for (const [k, spec] of Object.entries(this.fields)) {
      serializedFields[k] = serializeField(k, spec);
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

/** Define a single strongly-typed telemetry event token. */
export function defineTelemetryEvent<const F extends TTelemetryFieldsDef = Record<string, never>>(
  def: ITelemetryEventDefinition<F>,
): TelemetryEventToken<F> {
  return new TelemetryEventToken(def);
}

/** Assemble an array of granular TelemetryEventTokens into a validated schema list for a tile or palette. */
export function defineTelemetryEvents(
  events: readonly TelemetryEventToken<TTelemetryFieldsDef>[],
): readonly TelemetryEventToken<TTelemetryFieldsDef>[] {
  const seen = new Set<string>();
  for (const token of events) {
    if (!(token instanceof TelemetryEventToken)) {
      throw new Error('defineTelemetryEvents expects an array of TelemetryEventToken instances');
    }
    if (seen.has(token.name)) {
      throw new Error(`Duplicate telemetry event "${token.name}" in defineTelemetryEvents`);
    }
    seen.add(token.name);
  }
  return Object.freeze([...events]);
}

/** Convert exported telemetry event tokens or plain schemas into JSON-serializable ITelemetryEventSchema[]. */
export function serializeTelemetryEvents(input: unknown): ITelemetryEventSchema[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: ITelemetryEventSchema[] = [];
  for (const item of input) {
    const schema: ITelemetryEventSchema | null = item instanceof TelemetryEventToken
      ? item.schema
      : (item && typeof item === 'object' && typeof (item as ITelemetryEventSchema).name === 'string' && (item as ITelemetryEventSchema).fields && typeof (item as ITelemetryEventSchema).fields === 'object')
        ? (item as ITelemetryEventSchema)
        : null;
    if (!schema || !EVENT_NAME_RE.test(schema.name) || seen.has(schema.name)) continue;
    seen.add(schema.name);
    out.push(schema);
  }
  return out;
}

export interface IValidatedAttrsResult {
  readonly attrs: TTelemetryAttrs;
  readonly droppedKeys: readonly string[];
  readonly missingRequired: readonly string[];
}

/**
 * Validate and sanitize an attrs object against a declared ITelemetryEventSchema.
 * Strips undeclared keys and drops values whose runtime type violates the schema (soft-strict).
 */
export function validateEventAttrs(
  schema: ITelemetryEventSchema,
  raw: Record<string, unknown> | undefined | null,
): IValidatedAttrsResult {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const attrs: TTelemetryAttrs = {};
  const droppedKeys: string[] = [];
  const missingRequired: string[] = [];

  for (const key of Object.keys(input)) {
    if (!(key in schema.fields)) {
      droppedKeys.push(key);
    }
  }

  for (const [key, field] of Object.entries(schema.fields)) {
    const val = input[key];
    if (val === undefined || val === null || val === '') {
      if (field.required) missingRequired.push(key);
      continue;
    }

    if (field.type === 'number') {
      const num = typeof val === 'number' ? val : (typeof val === 'string' && val.trim() !== '' ? Number(val) : NaN);
      if (Number.isFinite(num)) {
        attrs[key] = num;
      } else {
        droppedKeys.push(key);
        if (field.required) missingRequired.push(key);
      }
      continue;
    }

    if (field.type === 'boolean') {
      if (typeof val === 'boolean') {
        attrs[key] = val;
      } else if (val === 'true' || val === 'false') {
        attrs[key] = val === 'true';
      } else {
        droppedKeys.push(key);
        if (field.required) missingRequired.push(key);
      }
      continue;
    }

    if (field.type === 'enum') {
      const s = typeof val === 'string' ? val : (typeof val === 'number' || typeof val === 'boolean' ? String(val) : '');
      if (s && field.values && field.values.includes(s)) {
        attrs[key] = s;
      } else {
        droppedKeys.push(key);
        if (field.required) missingRequired.push(key);
      }
      continue;
    }

    if (field.type === 'date') {
      const s = typeof val === 'string' ? val.trim() : '';
      if (s && ISO_DATE_RE.test(s)) {
        attrs[key] = s;
      } else {
        droppedKeys.push(key);
        if (field.required) missingRequired.push(key);
      }
      continue;
    }

    if (field.type === 'id') {
      const s = typeof val === 'string' ? redactText(val, 128) : typeof val === 'number' ? String(val) : '';
      if (s) {
        attrs[key] = s;
      } else {
        droppedKeys.push(key);
        if (field.required) missingRequired.push(key);
      }
      continue;
    }

    // 'string'
    const maxLen = field.maxLength && field.maxLength > 0 ? Math.min(512, field.maxLength) : 512;
    const s = typeof val === 'string' ? redactText(val, maxLen) : (typeof val === 'number' || typeof val === 'boolean' ? String(val) : '');
    if (s) {
      attrs[key] = s;
    } else {
      droppedKeys.push(key);
      if (field.required) missingRequired.push(key);
    }
  }

  return { attrs, droppedKeys, missingRequired };
}

// ---- Built-in Host Telemetry Events Catalog ----------------------------------------------------

const hostRequestStart = defineTelemetryEvent({
  name: 'request.start',
  stage: 'edge',
  description: 'Incoming HTTP request entered the edge host.',
  fields: {
    method: { type: 'enum', values: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const },
  },
});

const hostRequestPassed = defineTelemetryEvent({
  name: 'request.passed',
  stage: 'gate',
  description: 'Request passed gatekeeper authentication and rate limits.',
  fields: {},
});

const hostRequestBlocked = defineTelemetryEvent({
  name: 'request.blocked',
  stage: 'gate',
  description: 'Request was rejected or redirected by gatekeeper.',
  fields: {},
});

const hostRequestRateLimited = defineTelemetryEvent({
  name: 'request.rate_limited',
  stage: 'gate',
  description: 'Request hit visitor rate limits.',
  fields: {},
});

const hostRouteMatched = defineTelemetryEvent({
  name: 'route.matched',
  stage: 'route',
  description: 'Site router matched the incoming URL to a published page or handler.',
  fields: {},
});

const hostSsrRender = defineTelemetryEvent({
  name: 'ssr.render',
  stage: 'ssr',
  description: 'Server-side rendered HTML response completed.',
  fields: {
    cache: { type: 'enum', values: ['hit', 'miss', 'bypass'] as const },
  },
});

const hostSsrError = defineTelemetryEvent({
  name: 'ssr.error',
  stage: 'ssr',
  kind: 'error',
  description: 'Server-side render threw an unhandled error.',
  fields: {
    errorName: { type: 'string' },
    errorCode: { type: 'string' },
  },
});

const hostActionCall = defineTelemetryEvent({
  name: 'action.call',
  stage: 'action',
  description: 'Server action invoked from a tile or HTTP endpoint.',
  fields: {
    action: { type: 'string' },
  },
});

const hostActionOk = defineTelemetryEvent({
  name: 'action.ok',
  stage: 'action',
  description: 'Server action completed successfully.',
  fields: {
    action: { type: 'string' },
  },
});

const hostActionError = defineTelemetryEvent({
  name: 'action.error',
  stage: 'action',
  kind: 'error',
  description: 'Server action threw or returned an error.',
  fields: {
    action: { type: 'string' },
    errorName: { type: 'string' },
    errorCode: { type: 'string' },
  },
});

const hostRequestEnd = defineTelemetryEvent({
  name: 'request.end',
  stage: 'edge',
  description: 'Edge host finished serving the HTTP response.',
  fields: {},
});

const hostClientHydrated = defineTelemetryEvent({
  name: 'client.hydrated',
  stage: 'client',
  description: 'Browser finished hydrating the page tree.',
  fields: {},
});

const hostClientError = defineTelemetryEvent({
  name: 'client.error',
  stage: 'client',
  kind: 'error',
  description: 'Unhandled browser or tile render error captured by error boundary.',
  fields: {
    errorName: { type: 'string' },
    errorCode: { type: 'string' },
    stack: { type: 'string' },
  },
});

const hostLazyLoaded = defineTelemetryEvent({
  name: 'lazy.loaded',
  stage: 'client',
  description: 'Lazy-loaded client tile finished loading on demand.',
  fields: {},
});

/** Built-in platform host events emitted automatically for every Mosetta site. */
export const HOST_TELEMETRY_EVENT_TOKENS = defineTelemetryEvents([
  hostRequestStart,
  hostRequestPassed,
  hostRequestBlocked,
  hostRequestRateLimited,
  hostRouteMatched,
  hostSsrRender,
  hostSsrError,
  hostActionCall,
  hostActionOk,
  hostActionError,
  hostRequestEnd,
  hostClientHydrated,
  hostClientError,
  hostLazyLoaded,
]);

export const HOST_TELEMETRY_EVENTS: readonly ITelemetryEventSchema[] = HOST_TELEMETRY_EVENT_TOKENS.map((t) => t.schema);

// ---- Project Telemetry Catalog (Host + Connected Palettes) -------------------------------------

export interface ITelemetryCatalogGroup {
  readonly source: 'host' | 'palette';
  readonly brand: string;
  readonly tileName?: string;
  readonly version?: string;
  readonly events: readonly ITelemetryEventSchema[];
}

export interface IProjectTelemetryCatalog {
  readonly projectId: string;
  readonly schemaHash: string;
  readonly groups: readonly ITelemetryCatalogGroup[];
  readonly events: readonly ITelemetryEventSchema[];
}

export interface IDescriptorWithTelemetry {
  readonly reference?: {
    readonly namespace?: string;
    readonly name?: string;
    readonly version?: string;
    readonly type?: string;
  };
  readonly telemetryEvents?: readonly ITelemetryEventSchema[];
  readonly paletteTelemetryEvents?: readonly ITelemetryEventSchema[];
}

function stableHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * Assemble a project's complete event schema catalog from built-in host events plus
 * any `telemetryEvents` / `paletteTelemetryEvents` found in connected palette `modules.json` descriptors.
 */
export function buildProjectTelemetryCatalog(
  projectId: string,
  descriptors: readonly IDescriptorWithTelemetry[],
): IProjectTelemetryCatalog {
  const groups: ITelemetryCatalogGroup[] = [
    {
      source: 'host',
      brand: 'mosetta-host',
      events: HOST_TELEMETRY_EVENTS,
    },
  ];
  const byName = new Map<string, ITelemetryEventSchema>();
  for (const ev of HOST_TELEMETRY_EVENTS) byName.set(ev.name, ev);

  const seenPaletteLevel = new Set<string>();
  const seenTileGroup = new Set<string>();

  const addGroup = (
    seen: Set<string>,
    key: string,
    raw: readonly ITelemetryEventSchema[] | undefined,
    meta: { readonly brand: string; readonly tileName?: string; readonly version?: string },
  ): void => {
    if (!Array.isArray(raw) || raw.length === 0 || seen.has(key)) return;
    seen.add(key);
    const clean = serializeTelemetryEvents(raw);
    if (clean.length === 0) return;
    groups.push({ source: 'palette', ...meta, events: clean });
    for (const ev of clean) byName.set(ev.name, ev);
  };

  for (const desc of descriptors) {
    const brand = desc.reference?.namespace || 'palette';
    const version = desc.reference?.version;
    const tileName = desc.reference?.name;
    addGroup(seenPaletteLevel, `${brand}@${version ?? ''}`, desc.paletteTelemetryEvents, {
      brand,
      ...(version ? { version } : {}),
    });
    addGroup(seenTileGroup, `${brand}/${tileName ?? ''}@${version ?? ''}`, desc.telemetryEvents, {
      brand,
      ...(tileName ? { tileName } : {}),
      ...(version ? { version } : {}),
    });
  }

  const events = [...byName.values()];
  const schemaHash = stableHash(JSON.stringify(events));
  return { projectId, schemaHash, groups, events };
}
