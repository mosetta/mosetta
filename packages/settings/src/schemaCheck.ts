import { checkSettings as checkSettingsEngine } from './schemaCheckEngine.mjs';

export interface ISettingsIssue {
  /** where, as a dotted path into the settings (`styles.root.base`); empty — the settings themselves */
  readonly path: string;
  readonly message: string;
  /** what is wrong: a setting the block does not have (it can go), one it needs and lacks, or a value it does not take */
  readonly kind: 'unknown' | 'missing' | 'value';
}

export type TSchema = Readonly<Record<string, unknown>>;

/**
 * Checks a block's settings object against its JSON Schema without importing Zod.
 * Returns an empty array when every field satisfies the schema.
 */
export function checkSettings(schema: TSchema, value: unknown): ISettingsIssue[] {
  return checkSettingsEngine(schema, value);
}
