import { diffSettingsSchemas as diffSettingsSchemasEngine } from './migrationsDiffEngine.mjs';

/** Category of a single difference between two block settings JSON Schemas. */
export type TSchemaChangeKind
  = | 'field_removed'
    | 'field_added_required'
    | 'type_changed'
    | 'enum_narrowed'
    | 'constraint_tightened'
    | 'field_added_optional'
    | 'enum_widened';

/** One structural difference detected between a previous and next settings JSON Schema. */
export interface ISchemaDiffChange {
  readonly path: string;
  readonly kind: TSchemaChangeKind;
  readonly breaking: boolean;
  readonly message: string;
  readonly before?: unknown;
  readonly after?: unknown;
}

/** Structured summary of breaking and non-breaking changes between two settings schemas. */
export interface ISchemaDiffResult {
  readonly breaking: readonly ISchemaDiffChange[];
  readonly nonBreaking: readonly ISchemaDiffChange[];
  readonly hasBreaking: boolean;
}

/** Compares two block settings JSON Schemas and classifies breaking vs non-breaking changes. */
export function diffSettingsSchemas(
  previousSchema: Readonly<Record<string, unknown>> | null | undefined,
  nextSchema: Readonly<Record<string, unknown>> | null | undefined,
): ISchemaDiffResult {
  return diffSettingsSchemasEngine(previousSchema, nextSchema);
}
