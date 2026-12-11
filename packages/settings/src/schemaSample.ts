import { synthesizeSampleFromSchema as synthesizeSampleFromSchemaEngine } from './migrationsDiffEngine.mjs';

/** Synthesizes a minimal valid settings object from a JSON Schema when `defaultSettings()` is absent. */
export function synthesizeSampleFromSchema(
  schema: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, unknown> {
  return synthesizeSampleFromSchemaEngine(schema);
}
