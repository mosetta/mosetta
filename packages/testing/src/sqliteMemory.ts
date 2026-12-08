import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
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
  throw new TestingError('TESTING_SQLITE_PARAM', `Unsupported SQLite parameter type: ${typeof value}`);
}

function skipComment(script: string, index: number): number | null {
  const ch = script[index];
  const next = script[index + 1];
  if (ch === '-' && next === '-') {
    const nl = script.indexOf('\n', index + 2);
    return nl === -1 ? script.length : nl + 1;
  }
  if (ch === '/' && next === '*') {
    const end = script.indexOf('*/', index + 2);
    return end === -1 ? script.length : end + 2;
  }
  return null;
}

function skipQuoted(script: string, index: number): number {
  const quote = script[index];
  let i = index + 1;
  while (i < script.length) {
    if (script[i] === quote) {
      if (script[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return script.length;
}

/** Splits a multi-statement SQL script on top-level semicolons outside strings and comments. */
export function splitSqlScript(script: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;

  while (i < script.length) {
    const commentEnd = skipComment(script, i);
    if (commentEnd !== null) {
      i = commentEnd;
      continue;
    }
    const ch = script[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipQuoted(script, i);
      continue;
    }
    if (ch === ';') {
      const part = script.slice(start, i).trim();
      if (part) statements.push(part);
      start = i + 1;
    }
    i += 1;
  }

  const tail = script.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

function executeSingle(db: DatabaseSync, sql: string, params: readonly unknown[]): IDatabaseQuery {
  const bound = params.map(toSqlInput);
  const stmt = db.prepare(sql);
  const cols = stmt.columns().map((column) => column.name);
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

/**
 * In-memory SQLite database implementing Mosetta's `IDatabaseRpc` over Node.js `node:sqlite`.
 * Runs real SQL, foreign keys, `RETURNING`, atomic `batch()` transactions, and idempotent migrations.
 */
export class SqliteMemoryDatabase implements IDatabaseRpc {
  readonly raw: DatabaseSync;

  private closed = false;

  constructor(location = ':memory:') {
    this.raw = new DatabaseSync(location);
    this.raw.exec('PRAGMA foreign_keys = ON');
  }

  /** Returns a D1-compatible `IDatabase` handle backed by this SQLite instance. */
  asDatabase(): IDatabase {
    return databaseOf(this);
  }

  query(sql: string, params: readonly unknown[] = []): Promise<IDatabaseQuery> {
    try {
      this.ensureOpen();
      if (params.length === 0) {
        const parts = splitSqlScript(sql);
        if (parts.length === 0) return Promise.resolve(EMPTY_QUERY);
        if (parts.length > 1) {
          let last = EMPTY_QUERY;
          for (const part of parts) {
            last = executeSingle(this.raw, part, []);
          }
          return Promise.resolve(last);
        }
      }
      return Promise.resolve(executeSingle(this.raw, sql, params));
    } catch (caught) {
      return Promise.reject(Errors.toError(caught));
    }
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    try {
      this.ensureOpen();
      if (statements.length === 0) return Promise.resolve([]);
      const runAll = (): IDatabaseQuery[] => statements.map((stmt) => executeSingle(this.raw, stmt.sql, stmt.params));
      return Promise.resolve(this.runInTransaction(runAll));
    } catch (caught) {
      return Promise.reject(Errors.toError(caught));
    }
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    try {
      this.ensureOpen();
      return Promise.resolve(this.runInTransaction(() => this.applyMigrationsSync(migrations)));
    } catch (caught) {
      return Promise.reject(Errors.toError(caught));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.raw.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private applyMigrationsSync(migrations: readonly IMigration[]): string[] {
    this.raw.exec(
      'CREATE TABLE IF NOT EXISTS _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime(\'now\')))',
    );
    const appliedRows = this.raw.prepare('SELECT name FROM _mosetta_migrations').all() as { name: string }[];
    const seen = new Set(appliedRows.map((row) => row.name));
    const newlyApplied: string[] = [];
    const recordStmt = this.raw.prepare('INSERT INTO _mosetta_migrations (name) VALUES (?)');

    for (const migration of migrations) {
      if (seen.has(migration.name)) continue;
      for (const part of splitSqlScript(migration.sql)) {
        this.raw.exec(part);
      }
      recordStmt.run(migration.name);
      seen.add(migration.name);
      newlyApplied.push(migration.name);
    }
    return newlyApplied;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new TestingError('TESTING_DISPOSED', 'SqliteMemoryDatabase has already been closed.');
    }
  }

  private runInTransaction<T>(work: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.raw.exec('COMMIT');
      return result;
    } catch (caught) {
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        // safe: SQLite may have already rolled back automatically on statement failure
      }
      throw Errors.toError(caught);
    }
  }
}

/** Creates an isolated in-memory SQLite database ready for `ServerAction` tests. */
export function createMemoryDatabase(): SqliteMemoryDatabase {
  return new SqliteMemoryDatabase(':memory:');
}
