import { DatabaseSync } from 'node:sqlite';
import { bindSqlite, splitSqlStatements } from '@mosetta/sql/sqlite';
import type { SqliteBinding } from '@mosetta/sql/sqlite';
import { Errors } from '@mosetta/core';
import { databaseOf } from '@mosetta/server-action/server';
import type {
  IDatabase,
  IDatabaseQuery,
  IDatabaseRpc,
  IDatabaseStatement,
  IMigration,
} from '@mosetta/server-action/server';
import { TestingError } from './errors';

/** Split a SQLite script, keeping comments, string literals and trigger bodies intact. */
export function splitSqlScript(script: string): string[] {
  return splitSqlStatements(script);
}

/**
 * In-memory SQLite database implementing Mosetta's `IDatabaseRpc` over Node.js `node:sqlite`.
 * Runs real SQL, foreign keys, `RETURNING`, atomic `batch()` transactions, and idempotent migrations.
 */
export class SqliteMemoryDatabase implements IDatabaseRpc {
  readonly raw: DatabaseSync;

  private readonly storage: SqliteBinding;

  private closed = false;

  constructor(location = ':memory:') {
    this.raw = new DatabaseSync(location, { enableForeignKeyConstraints: true });
    this.storage = bindSqlite(this.raw, {
      error: (_code, message) => new TestingError('TESTING_SQLITE_PARAM', message),
    });
  }

  /** Returns a D1-compatible `IDatabase` handle backed by this SQLite instance. */
  asDatabase(): IDatabase {
    return databaseOf(this);
  }

  query(sql: string, params: readonly unknown[] = []): Promise<IDatabaseQuery> {
    try {
      this.ensureOpen();
      return Promise.resolve(this.execute(sql, params));
    } catch (caught) {
      return Promise.reject(Errors.toError(caught));
    }
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    try {
      this.ensureOpen();
      if (statements.length === 0) return Promise.resolve([]);
      const runAll = (): IDatabaseQuery[] => statements.map((stmt) => this.execute(stmt.sql, stmt.params));
      return Promise.resolve(this.storage.transaction(runAll));
    } catch (caught) {
      return Promise.reject(Errors.toError(caught));
    }
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    try {
      this.ensureOpen();
      return Promise.resolve(this.storage.transaction(() => this.applyMigrationsSync(migrations)));
    } catch (caught) {
      return Promise.reject(Errors.toError(caught));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.raw.isOpen) this.raw.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private execute(query: string, params: readonly unknown[]): IDatabaseQuery {
    const cursor = this.storage.sql.exec(query, ...params);
    const columns = cursor.columnNames;
    // The test RPC reports reads for result sets (including RETURNING) and direct
    // writes for other statements. Trigger side effects are excluded from changes.
    const changes = columns.length ? 0 : cursor.changes;
    return {
      columns,
      rows: [...cursor.raw()],
      changes,
      lastRowId: columns.length ? 0 : cursor.lastInsertRowId,
      rowsRead: cursor.rowsRead,
      rowsWritten: changes,
    };
  }

  private applyMigrationsSync(migrations: readonly IMigration[]): string[] {
    const { sql } = this.storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS _mosetta_migrations (
      name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    const appliedRows = sql.exec<{ name: string }>('SELECT name FROM _mosetta_migrations').toArray();
    const seen = new Set(appliedRows.map((row) => row.name));
    const newlyApplied: string[] = [];
    for (const migration of migrations) {
      if (seen.has(migration.name)) continue;
      sql.exec(migration.sql);
      sql.exec('INSERT INTO _mosetta_migrations (name) VALUES (?)', migration.name);
      seen.add(migration.name);
      newlyApplied.push(migration.name);
    }
    return newlyApplied;
  }

  private ensureOpen(): void {
    if (this.closed || !this.raw.isOpen) {
      throw new TestingError('TESTING_DISPOSED', 'SqliteMemoryDatabase has already been closed.');
    }
  }
}

/** Creates an isolated in-memory SQLite database ready for `ServerAction` tests. */
export function createMemoryDatabase(): SqliteMemoryDatabase {
  return new SqliteMemoryDatabase(':memory:');
}
