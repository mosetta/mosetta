import type {
  IMigrationRunOptions,
  TMigrationRunResult,
  TSettingsMigrations,
} from './migrations';
import type { ISchemaDiffResult } from './schemaDiff';

export declare function defineMigrations<T extends TSettingsMigrations>(migrations: T): T;
export declare function validateMigrationsMap(migrations: unknown): readonly string[];
export declare function selectMigrationSteps(
  migrations: TSettingsMigrations | null | undefined,
  fromVersion: string,
  toVersion: string,
): readonly string[];
export declare function runSettingsMigrations(options: IMigrationRunOptions): TMigrationRunResult;
export declare function diffSettingsSchemas(
  previousSchema: Readonly<Record<string, unknown>> | null | undefined,
  nextSchema: Readonly<Record<string, unknown>> | null | undefined,
): ISchemaDiffResult;
export declare function synthesizeSampleFromSchema(
  schema: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, unknown>;
