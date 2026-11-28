import type { TTelemetryAttrs, TTelemetryKind, TTelemetryStage } from './types';

export const TELEMETRY_EVENT_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._:-]{0,95}$/;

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

export interface IValidatedAttrsResult {
  readonly attrs: TTelemetryAttrs;
  readonly droppedKeys: readonly string[];
  readonly missingRequired: readonly string[];
}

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
