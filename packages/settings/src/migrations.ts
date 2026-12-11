import {
  defineMigrations as defineMigrationsEngine,
  runSettingsMigrations as runSettingsMigrationsEngine,
  selectMigrationSteps as selectMigrationStepsEngine,
  validateMigrationsMap as validateMigrationsMapEngine,
} from './migrationsDiffEngine.mjs';

/** A pure deterministic step transforming a block's settings record for a target version. */
export type TSettingsMigrationStep = (settings: Record<string, unknown>) => Record<string, unknown>;

/** Map of strict `X.Y.Z` palette versions to pure settings migration steps. */
export type TSettingsMigrations = Readonly<Record<string, TSettingsMigrationStep>>;

/** Inputs for running a sequential versioned chain of settings migrations. */
export interface IMigrationRunOptions {
  readonly migrations: TSettingsMigrations | null | undefined;
  readonly settings: Record<string, unknown>;
  readonly fromVersion: string;
  readonly toVersion: string;
}

/** Closed outcome of executing a settings migration chain. */
export type TMigrationRunResult
  = | {
    readonly ok: true;
    readonly settings: Record<string, unknown>;
    readonly appliedSteps: readonly string[];
  }
  | {
    readonly ok: false;
    readonly failedStep: string;
    readonly message: string;
    readonly appliedSteps: readonly string[];
  };

/**
 * Identity helper declaring a typed map of pure versioned settings migrations inside `*.settings.ts`.
 * Every key must be a strict `X.Y.Z` palette version and every value a synchronous pure function.
 */
export function defineMigrations<T extends TSettingsMigrations>(migrations: T): T {
  return defineMigrationsEngine(migrations);
}

/** Validates a `migrations` export map and returns human-readable errors (empty when valid). */
export function validateMigrationsMap(migrations: unknown): readonly string[] {
  return validateMigrationsMapEngine(migrations);
}

/** Returns ordered semver steps `s` such that `fromVersion < s <= toVersion`. */
export function selectMigrationSteps(
  migrations: TSettingsMigrations | null | undefined,
  fromVersion: string,
  toVersion: string,
): readonly string[] {
  return selectMigrationStepsEngine(migrations, fromVersion, toVersion);
}

/**
 * Executes all applicable migration steps (`fromVersion < step <= toVersion`) in semver order.
 * Pure, synchronous, JSON-cloned between steps so no step can mutate caller state.
 */
export function runSettingsMigrations(options: IMigrationRunOptions): TMigrationRunResult {
  return runSettingsMigrationsEngine(options);
}
