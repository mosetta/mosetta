// Node.js 22+ `node:sqlite` (DatabaseSync) adapters for ISqlDatabase and IDatabaseRpc.
// Exported strictly from `@mosetta/sqlite-http/node` so Web/Edge/Deno bundles importing the
// default entrypoint or `@mosetta/sqlite-http/hrana` never reference `node:sqlite`.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { applySqlMigrations, splitSqlStatements } from './migrations';
import type {
  IDatabaseQuery,
  IDatabaseRpc,
  IDatabaseStatement,
  IMigration,
  ISqlDatabase,
  ISqlStatement,
} from './types';

export interface INodeSqliteOptions {
  /** Enable WAL journal mode for file-backed databases (defaults to `true`). */
  readonly wal?: boolean;
  /** Enable `PRAGMA foreign_keys = ON` (defaults to `true`). */
  readonly foreignKeys?: boolean;
  /** SQLite `busy_timeout` in milliseconds (defaults to `5000`). */
  readonly busyTimeoutMs?: number;
  /** Apply initialization PRAGMAs on construction (defaults to `true`). */
  readonly configurePragmas?: boolean;
}

export interface INodeSqliteProjectPoolOptions extends INodeSqliteOptions {
  /**
   * Directory for per-project `.sqlite` files, or `':memory:'` (default) for in-memory databases.
   */
  readonly directory?: string;
}

const EMPTY_QUERY: IDatabaseQuery = {
  columns: [],
  rows: [],
  changes: 0,
  lastRowId: 0,
  rowsRead: 0,
  rowsWritten: 0,
};

function toSqlInput(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(`Unsupported SQLite parameter type: ${typeof value}`);
}

function configureDatabasePragmas(
  raw: DatabaseSync,
  location: string | null,
  options: INodeSqliteOptions,
): void {
  if (options.configurePragmas === false) return;
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  if (Number.isInteger(busyTimeoutMs) && busyTimeoutMs >= 0) {
    raw.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  }
  if ((options.wal ?? true) && location !== ':memory:') {
    raw.exec('PRAGMA journal_mode = WAL');
  }
  if (options.foreignKeys ?? true) {
    raw.exec('PRAGMA foreign_keys = ON');
  }
}

function safeRollback(raw: DatabaseSync): void {
  try {
    raw.exec('ROLLBACK');
  } catch {
    // SQLite may have already rolled back the transaction automatically on certain errors.
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

class NodeSqliteStatement implements ISqlStatement {
  constructor(
    readonly owner: NodeSqliteDatabase,
    private readonly raw: DatabaseSync,
    readonly sql: string,
    readonly params: readonly SQLInputValue[] = [],
  ) {}

  bind(...values: unknown[]): ISqlStatement {
    return new NodeSqliteStatement(this.owner, this.raw, this.sql, values.map(toSqlInput));
  }

  first<T = Record<string, unknown>>(): Promise<T | null> {
    try {
      const row = this.raw.prepare(this.sql).get(...this.params) as T | undefined;
      return Promise.resolve(row ?? null);
    } catch (error) {
      return Promise.reject(asError(error));
    }
  }

  all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    try {
      const results = this.raw.prepare(this.sql).all(...this.params) as T[];
      return Promise.resolve({ results });
    } catch (error) {
      return Promise.reject(asError(error));
    }
  }

  run(): Promise<{ meta: { changes?: number } }> {
    try {
      return Promise.resolve(this.runSync());
    } catch (error) {
      return Promise.reject(asError(error));
    }
  }

  runSync(): { meta: { changes: number } } {
    const result = this.raw.prepare(this.sql).run(...this.params);
    return { meta: { changes: Number(result.changes) } };
  }
}

/** Portable `ISqlDatabase` backed by Node.js `node:sqlite` (`DatabaseSync`). */
export class NodeSqliteDatabase implements ISqlDatabase {
  readonly raw: DatabaseSync;

  private readonly ownsHandle: boolean;

  constructor(source: string | DatabaseSync = ':memory:', options: INodeSqliteOptions = {}) {
    if (typeof source === 'string') {
      this.raw = new DatabaseSync(source);
      this.ownsHandle = true;
      configureDatabasePragmas(this.raw, source, options);
    } else {
      this.raw = source;
      this.ownsHandle = false;
      configureDatabasePragmas(this.raw, null, options);
    }
  }

  prepare(sql: string): ISqlStatement {
    return new NodeSqliteStatement(this, this.raw, sql);
  }

  batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]> {
    if (statements.length === 0) return Promise.resolve([]);
    const owned: NodeSqliteStatement[] = [];
    for (const stmt of statements) {
      if (!(stmt instanceof NodeSqliteStatement) || stmt.owner !== this) {
        return Promise.reject(
          new Error('batch() only accepts statements created by this NodeSqliteDatabase instance'),
        );
      }
      owned.push(stmt);
    }

    try {
      this.raw.exec('BEGIN IMMEDIATE');
      try {
        const results = owned.map((stmt) => stmt.runSync());
        this.raw.exec('COMMIT');
        return Promise.resolve(results);
      } catch (error) {
        safeRollback(this.raw);
        return Promise.reject(asError(error));
      }
    } catch (error) {
      return Promise.reject(asError(error));
    }
  }

  close(): void {
    if (this.ownsHandle) {
      this.raw.close();
    }
  }
}

function executeStatementSync(
  raw: DatabaseSync,
  sql: string,
  params: readonly unknown[],
): IDatabaseQuery {
  const bound = params.map(toSqlInput);
  const stmt = raw.prepare(sql);
  const cols = stmt.columns().map((col) => col.name);
  if (cols.length > 0) {
    const records = stmt.all(...bound);
    const rows = records.map((record) => cols.map((name) => record[name]));
    return {
      columns: cols,
      rows,
      changes: 0,
      lastRowId: 0,
      rowsRead: rows.length,
      rowsWritten: 0,
    };
  }
  const result = stmt.run(...bound);
  const changes = Number(result.changes);
  return {
    columns: [],
    rows: [],
    changes,
    lastRowId: Number(result.lastInsertRowid),
    rowsRead: 0,
    rowsWritten: changes,
  };
}

/** Portable `IDatabaseRpc` backed by Node.js `node:sqlite` (`DatabaseSync`). */
export class NodeSqliteDatabaseRpc implements IDatabaseRpc {
  readonly sqlDatabase: NodeSqliteDatabase;

  constructor(
    source: string | DatabaseSync | NodeSqliteDatabase = ':memory:',
    options: INodeSqliteOptions = {},
  ) {
    this.sqlDatabase = source instanceof NodeSqliteDatabase
      ? source
      : new NodeSqliteDatabase(source, options);
  }

  get raw(): DatabaseSync {
    return this.sqlDatabase.raw;
  }

  query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    try {
      if (params.length === 0) {
        const statements = splitSqlStatements(sql);
        if (statements.length === 0) return Promise.resolve(EMPTY_QUERY);
        let last: IDatabaseQuery = EMPTY_QUERY;
        for (const stmt of statements) {
          last = executeStatementSync(this.raw, stmt, []);
        }
        return Promise.resolve(last);
      }
      return Promise.resolve(executeStatementSync(this.raw, sql, params));
    } catch (error) {
      return Promise.reject(asError(error));
    }
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    if (statements.length === 0) return Promise.resolve([]);
    try {
      this.raw.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((stmt) => executeStatementSync(this.raw, stmt.sql, stmt.params));
        this.raw.exec('COMMIT');
        return Promise.resolve(results);
      } catch (error) {
        safeRollback(this.raw);
        return Promise.reject(asError(error));
      }
    } catch (error) {
      return Promise.reject(asError(error));
    }
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    return applySqlMigrations(this.sqlDatabase, migrations);
  }

  close(): void {
    this.sqlDatabase.close();
  }
}

const SAFE_PROJECT_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

function safeProjectFileName(projectId: string): string {
  const sanitized = projectId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  if (!sanitized || !SAFE_PROJECT_FILENAME_RE.test(sanitized)) {
    throw new Error(`Invalid project id for SQLite file pool: ${JSON.stringify(projectId)}`);
  }
  return `${sanitized}.sqlite`;
}

/**
 * Per-project `node:sqlite` database pool supporting either a filesystem directory
 * (one WAL-mode `.sqlite` file per project) or isolated `:memory:` databases for tests.
 */
export class NodeSqliteProjectPool {
  private readonly entries = new Map<string, NodeSqliteDatabaseRpc>();

  private readonly directory: string;

  private readonly options: INodeSqliteOptions;

  constructor(options: INodeSqliteProjectPoolOptions = {}) {
    this.directory = options.directory ?? ':memory:';
    this.options = {
      wal: options.wal,
      foreignKeys: options.foreignKeys,
      busyTimeoutMs: options.busyTimeoutMs,
      configurePragmas: options.configurePragmas,
    };
  }

  pathFor(projectId: string): string {
    if (this.directory === ':memory:') return ':memory:';
    return path.join(this.directory, safeProjectFileName(projectId));
  }

  rpcFor(projectId: string): NodeSqliteDatabaseRpc {
    let rpc = this.entries.get(projectId);
    if (!rpc) {
      const location = this.pathFor(projectId);
      if (location !== ':memory:') {
        fs.mkdirSync(this.directory, { recursive: true });
      }
      rpc = new NodeSqliteDatabaseRpc(location, this.options);
      this.entries.set(projectId, rpc);
    }
    return rpc;
  }

  sqlFor(projectId: string): NodeSqliteDatabase {
    return this.rpcFor(projectId).sqlDatabase;
  }

  grantFor(projectId: string): () => NodeSqliteDatabaseRpc {
    return () => this.rpcFor(projectId);
  }

  close(projectId: string): void {
    const rpc = this.entries.get(projectId);
    if (!rpc) return;
    rpc.close();
    this.entries.delete(projectId);
  }

  closeAll(): void {
    for (const rpc of this.entries.values()) {
      rpc.close();
    }
    this.entries.clear();
  }
}
