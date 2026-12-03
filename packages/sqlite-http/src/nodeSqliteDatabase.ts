// Node.js 22+ `node:sqlite` (DatabaseSync) adapters for ISqlDatabase and IDatabaseRpc.
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { Errors } from '@mosetta/core';
import { SqliteValidationError } from './errors';
import { HranaValueCodec } from './hranaCodec';
import { SqlMigrationRunner, SqlScriptSplitter } from './migrations';
import { EMPTY_DATABASE_QUERY } from './types';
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

/** Shared synchronous execution, parameter coercion, pragma setup, and transaction helpers for `node:sqlite`. */
class NodeSqliteExecutor {
  static toSqlInput(value: unknown): SQLInputValue {
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      return value;
    }
    const bytes = HranaValueCodec.toBinaryBytes(value);
    if (bytes) return bytes;
    throw new SqliteValidationError(`Unsupported SQLite parameter type: ${typeof value}`, {
      field: 'params',
    });
  }

  static configurePragmas(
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

  static runInTransactionSync<T>(raw: DatabaseSync, work: () => T): T {
    raw.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      raw.exec('COMMIT');
      return result;
    } catch (error) {
      NodeSqliteExecutor.safeRollback(raw);
      throw Errors.toError(error);
    }
  }

  static executeStatementSync(
    raw: DatabaseSync,
    sql: string,
    params: readonly unknown[],
  ): IDatabaseQuery {
    const bound = params.map((param) => NodeSqliteExecutor.toSqlInput(param));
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

  private static safeRollback(raw: DatabaseSync): void {
    try {
      raw.exec('ROLLBACK');
    } catch {
      // safe: SQLite may have already rolled back the transaction automatically on certain errors.
    }
  }
}

/** Prepared statement bound to a `NodeSqliteDatabase` instance. */
export class NodeSqliteStatement implements ISqlStatement {
  constructor(
    readonly owner: NodeSqliteDatabase,
    readonly sql: string,
    readonly params: readonly SQLInputValue[] = [],
  ) {}

  bind(...values: unknown[]): ISqlStatement {
    return new NodeSqliteStatement(
      this.owner,
      this.sql,
      values.map((value) => NodeSqliteExecutor.toSqlInput(value)),
    );
  }

  first<T = Record<string, unknown>>(): Promise<T | null> {
    try {
      const row = this.owner.raw.prepare(this.sql).get(...this.params) as T | undefined;
      return Promise.resolve(row ?? null);
    } catch (error) {
      return Promise.reject(Errors.toError(error));
    }
  }

  all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    try {
      const results = this.owner.raw.prepare(this.sql).all(...this.params) as T[];
      return Promise.resolve({ results });
    } catch (error) {
      return Promise.reject(Errors.toError(error));
    }
  }

  run(): Promise<{ meta: { changes?: number } }> {
    try {
      return Promise.resolve(this.runSync());
    } catch (error) {
      return Promise.reject(Errors.toError(error));
    }
  }

  runSync(): { meta: { changes: number } } {
    const result = this.owner.raw.prepare(this.sql).run(...this.params);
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
      NodeSqliteExecutor.configurePragmas(this.raw, source, options);
    } else {
      this.raw = source;
      this.ownsHandle = false;
      NodeSqliteExecutor.configurePragmas(this.raw, null, options);
    }
  }

  prepare(sql: string): ISqlStatement {
    return new NodeSqliteStatement(this, sql);
  }

  batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]> {
    if (statements.length === 0) return Promise.resolve([]);
    const owned: NodeSqliteStatement[] = [];
    for (const stmt of statements) {
      if (!(stmt instanceof NodeSqliteStatement) || stmt.owner !== this) {
        return Promise.reject(
          new SqliteValidationError(
            'batch() only accepts statements created by this NodeSqliteDatabase instance',
            { field: 'statements' },
          ),
        );
      }
      owned.push(stmt);
    }

    try {
      const results = NodeSqliteExecutor.runInTransactionSync(
        this.raw,
        () => owned.map((stmt, statementIndex) => {
          try {
            return stmt.runSync();
          } catch (error) {
            throw Object.assign(Errors.toError(error), { statementIndex });
          }
        }),
      );
      return Promise.resolve(results);
    } catch (error) {
      return Promise.reject(Errors.toError(error));
    }
  }

  close(): void {
    if (this.ownsHandle) {
      this.raw.close();
    }
  }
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
        const statements = SqlScriptSplitter.split(sql);
        if (statements.length === 0) return Promise.resolve(EMPTY_DATABASE_QUERY);
        let last: IDatabaseQuery = EMPTY_DATABASE_QUERY;
        for (const stmt of statements) {
          last = NodeSqliteExecutor.executeStatementSync(this.raw, stmt, []);
        }
        return Promise.resolve(last);
      }
      return Promise.resolve(NodeSqliteExecutor.executeStatementSync(this.raw, sql, params));
    } catch (error) {
      return Promise.reject(Errors.toError(error));
    }
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    if (statements.length === 0) return Promise.resolve([]);
    try {
      const results = NodeSqliteExecutor.runInTransactionSync(
        this.raw,
        () => statements.map(
          (stmt) => NodeSqliteExecutor.executeStatementSync(this.raw, stmt.sql, stmt.params),
        ),
      );
      return Promise.resolve(results);
    } catch (error) {
      return Promise.reject(Errors.toError(error));
    }
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    return SqlMigrationRunner.apply(this.sqlDatabase, migrations);
  }

  close(): void {
    this.sqlDatabase.close();
  }
}
