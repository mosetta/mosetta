export interface SqliteCursor<T = Record<string, unknown>> {
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly changes: number;
  readonly lastInsertRowId: number;
  raw<R = unknown[]>(): IterableIterator<R>;
  toArray(): T[];
  one(): T;
}
export interface SqliteBinding {
  readonly sql: {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]): SqliteCursor<T>;
  };
  transaction<T>(callback: () => T): T;
}
export interface SqliteStorage extends SqliteBinding {
  close(): void;
}
export interface SqliteOptions {
  error?: (code: 'SQL_NO_ROWS' | 'INVALID_SQL_PARAM', message: string) => Error;
}
/** Open a single SQLite file or :memory: for synchronous local operations. */
export function openSqlite(file: string, options?: SqliteOptions): SqliteStorage;
/** Adapt an existing SQLite connection. The caller retains ownership and must close it. */
export function bindSqlite(db: import('node:sqlite').DatabaseSync, options?: SqliteOptions): SqliteBinding;
/** Split SQLite scripts without cutting quoted strings, comments or trigger bodies. */
export function splitSqlStatements(sql: string): string[];
export class SqliteDumpError extends Error {}
/** Replay a restricted UTF-8 dump into a fresh staging file and return its table names. */
export function restoreSqliteDump(file: string, dump: Uint8Array): string[];
