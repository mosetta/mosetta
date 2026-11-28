// Portable SQLite and RPC database contracts matching Mosetta's tenancy ISqlDatabase and
// server-action IDatabaseRpc interfaces with zero runtime or framework dependencies.

/** A prepared SQL statement with bound positional parameters (`?`). */
export interface ISqlStatement {
  bind(...values: unknown[]): ISqlStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}

/** Minimal portable SQL database contract (D1-compatible subset). */
export interface ISqlDatabase {
  prepare(sql: string): ISqlStatement;
  /** Runs all statements in a single atomic transaction: all apply, or none. */
  batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]>;
}

/** Result of a single RPC statement in tabular form. */
export interface IDatabaseQuery {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly changes: number;
  readonly lastRowId: number;
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** One parameterized SQL statement for RPC batching. */
export interface IDatabaseStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** One named schema migration step, applied once in order. */
export interface IMigration {
  readonly name: string;
  readonly sql: string;
}

/** Portable RPC database capability contract for project databases. */
export interface IDatabaseRpc {
  /** Executes one statement (or a multi-statement script with empty params; returns the last result). */
  query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery>;
  /** Executes all statements in one atomic transaction: all apply, or none. */
  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]>;
  /** Applies unapplied migrations in order, recording each migration atomically. */
  migrate(migrations: readonly IMigration[]): Promise<string[]>;
}

/** Shared immutable empty query result for no-op scripts. */
export const EMPTY_DATABASE_QUERY: IDatabaseQuery = Object.freeze({
  columns: Object.freeze([]),
  rows: Object.freeze([]),
  changes: 0,
  lastRowId: 0,
  rowsRead: 0,
  rowsWritten: 0,
});
