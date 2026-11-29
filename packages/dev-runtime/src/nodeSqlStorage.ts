// Local SQLite storage adapter backed by Node.js built-in `node:sqlite`.
// Zero native npm dependencies, zero Cloudflare/Durable Object runtime APIs.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import { DevSqlError } from './errors';
import { NodeProjectDatabase } from './nodeProjectDatabase';
import type { INodeProjectDatabaseOptions } from './nodeProjectDatabase';
import { splitSqlStatements } from './sqlSplitter';

export { NodeProjectDatabase, splitSqlStatements };
export type { INodeProjectDatabaseOptions };

export interface ISqlCursor<T = Record<string, unknown>> {
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  raw<R = unknown[]>(): IterableIterator<R>;
  toArray(): T[];
  one(): T;
}

export interface ISqlStorage {
  readonly sql: {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]): ISqlCursor<T>;
  };
  transaction<T>(fn: () => T): T;
  close(): void;
}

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
  throw new DevSqlError(
    'INVALID_SQL_PARAM',
    `a parameter may be null, a number, a string, a boolean or bytes — not ${typeof value}`,
  );
}

interface INodeSqlCursorInit<T> {
  readonly columnNames: string[];
  readonly objects: T[];
  readonly rawRows: unknown[][];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

class NodeSqlCursor<T = Record<string, unknown>> implements ISqlCursor<T> {
  readonly columnNames: string[];

  readonly rowsRead: number;

  readonly rowsWritten: number;

  private readonly objects: T[];

  private readonly rawRows: unknown[][];

  constructor(init: INodeSqlCursorInit<T>) {
    this.columnNames = init.columnNames;
    this.objects = init.objects;
    this.rawRows = init.rawRows;
    this.rowsRead = init.rowsRead;
    this.rowsWritten = init.rowsWritten;
  }

  *raw<R = unknown[]>(): IterableIterator<R> {
    for (const row of this.rawRows) {
      yield row as R;
    }
  }

  toArray(): T[] {
    return [...this.objects];
  }

  one(): T {
    if (this.objects.length === 0) {
      throw new DevSqlError('SQL_NO_ROWS', 'SQL query returned no rows');
    }
    return this.objects[0];
  }
}

const EMPTY_CURSOR = new NodeSqlCursor<Record<string, unknown>>({
  columnNames: [],
  objects: [],
  rawRows: [],
  rowsRead: 0,
  rowsWritten: 0,
});

function execSingleStatement<T>(
  options: { readonly db: DatabaseSync; readonly totalChangesStmt: StatementSync; readonly query: string; readonly params: readonly unknown[] },
): NodeSqlCursor<T> {
  const { db, totalChangesStmt, query, params } = options;
  const bound = params.map(toSqlInput);
  const stmt = db.prepare(query);
  const cols = stmt.columns().map((col) => col.name);
  if (cols.length > 0) {
    const beforeRow = totalChangesStmt.get() as { n: number } | undefined;
    const beforeTotal = Number(beforeRow?.n ?? 0);
    const records = stmt.all(...bound) as Record<string, unknown>[];
    const afterRow = totalChangesStmt.get() as { n: number } | undefined;
    const rowsWritten = Math.max(0, Number(afterRow?.n ?? 0) - beforeTotal);
    const objects = records.map((record) => ({ ...record }) as T);
    const rawRows = records.map((record) => cols.map((name) => record[name]));
    return new NodeSqlCursor<T>({ columnNames: cols, objects, rawRows, rowsRead: objects.length, rowsWritten });
  }
  const result = stmt.run(...bound);
  return new NodeSqlCursor<T>({ columnNames: [], objects: [], rawRows: [], rowsRead: 0, rowsWritten: Number(result.changes) });
}

function runRootTransaction<T>(db: DatabaseSync, fn: () => T, onDepth: (depth: number) => void): T {
  db.exec('BEGIN IMMEDIATE');
  onDepth(1);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // safe: SQLite may have already rolled back on certain constraint/IO errors.
    }
    throw error;
  } finally {
    onDepth(0);
  }
}

function runSavepointTransaction<T>(
  db: DatabaseSync,
  txDepth: number,
  options: { readonly fn: () => T; readonly onDepth: (depth: number) => void },
): T {
  const savepoint = `mosetta_sp_${txDepth}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  options.onDepth(txDepth + 1);
  try {
    const result = options.fn();
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // safe: ignore secondary rollback errors if the transaction is already aborted.
    }
    throw error;
  } finally {
    options.onDepth(txDepth);
  }
}

/**
 * Opens a `node:sqlite` (`DatabaseSync`) database with WAL mode, busy timeout, multi-statement
 * DDL support, and nested savepoint transactions.
 */
export function openNodeSqlStorage(filePath: string): ISqlStorage {
  if (filePath !== ':memory:') {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA busy_timeout = 5000;');
  if (filePath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  const totalChangesStmt = db.prepare('SELECT total_changes() AS n');
  let txDepth = 0;
  let closed = false;

  const exec = <T = Record<string, unknown>>(query: string, ...params: unknown[]): ISqlCursor<T> => {
    if (params.length === 0) {
      const statements = splitSqlStatements(query);
      if (statements.length === 0) return EMPTY_CURSOR as unknown as ISqlCursor<T>;
      let last: NodeSqlCursor<T> = EMPTY_CURSOR as unknown as NodeSqlCursor<T>;
      for (const statement of statements) {
        last = execSingleStatement<T>({ db, totalChangesStmt, query: statement, params: [] });
      }
      return last;
    }
    return execSingleStatement<T>({ db, totalChangesStmt, query, params });
  };

  const transaction = <T>(fn: () => T): T => (
    txDepth === 0
      ? runRootTransaction(db, fn, (d) => {
        txDepth = d;
      })
      : runSavepointTransaction(db, txDepth, {
        fn,
        onDepth: (d) => {
          txDepth = d;
        },
      })
  );

  const close = (): void => {
    if (closed) return;
    closed = true;
    db.close();
  };

  return { sql: { exec }, transaction, close };
}
