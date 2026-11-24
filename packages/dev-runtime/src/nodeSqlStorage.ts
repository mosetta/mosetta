// Local SQLite storage and project database adapters backed by Node.js built-in `node:sqlite`.
// Zero native npm dependencies, zero Cloudflare/Durable Object runtime APIs.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';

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

export interface INodeProjectDatabaseOptions {
  /** Reject legacy mixed INTERNAL tables when running under managed local content profile. */
  readonly businessOnly?: boolean;
  /** Database file name inside `databaseDir` (defaults to `dev.sqlite`). */
  readonly fileName?: string;
}

const INTERNAL_LEGACY_TABLES = new Set([
  'editor_resources',
  'editor_journal',
  'mosetta_installations',
]);

const isWordChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95;
};

const isWhitespace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

function skipQuoted(sql: string, start: number, closeChar: string, doubledEscape: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === closeChar) {
      if (doubledEscape && sql[i + 1] === closeChar) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/**
 * Splits a multi-statement SQLite script into standalone statements without splitting inside
 * quoted literals/identifiers, comments, or `CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END;` blocks.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let stmtStart = 0;
  let hasToken = false;
  let headWords: string[] = [];
  let isTrigger = false;
  let blockDepth = 0;

  const pushStatement = (endIndex: number): void => {
    if (hasToken) {
      const trimmed = sql.slice(stmtStart, endIndex).trim();
      if (trimmed.length > 0) statements.push(trimmed);
    }
    stmtStart = endIndex + 1;
    hasToken = false;
    headWords = [];
    isTrigger = false;
    blockDepth = 0;
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = i < sql.length ? i + 2 : sql.length;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      hasToken = true;
      i = skipQuoted(sql, i, ch, true);
      continue;
    }
    if (ch === '[') {
      hasToken = true;
      i = skipQuoted(sql, i, ']', false);
      continue;
    }
    if (ch === ';') {
      if (blockDepth === 0) pushStatement(i);
      i += 1;
      continue;
    }
    if (isWordChar(ch)) {
      const wordStart = i;
      while (i < sql.length && isWordChar(sql[i])) i += 1;
      const word = sql.slice(wordStart, i).toUpperCase();
      hasToken = true;

      if (headWords.length < 3) {
        headWords.push(word);
        if (
          headWords[0] === 'CREATE'
          && (headWords[1] === 'TRIGGER'
            || ((headWords[1] === 'TEMP' || headWords[1] === 'TEMPORARY') && headWords[2] === 'TRIGGER'))
        ) {
          isTrigger = true;
        }
      }
      if (isTrigger) {
        if (word === 'BEGIN' && blockDepth === 0) blockDepth = 1;
        else if (word === 'CASE' && blockDepth > 0) blockDepth += 1;
        else if (word === 'END' && blockDepth > 0) blockDepth -= 1;
      }
      continue;
    }

    hasToken = true;
    i += 1;
  }

  pushStatement(sql.length);
  return statements;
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
  throw new TypeError(`a parameter may be null, a number, a string, a boolean or bytes — not ${typeof value}`);
}

class NodeSqlCursor<T = Record<string, unknown>> implements ISqlCursor<T> {
  constructor(
    readonly columnNames: string[],
    private readonly objects: T[],
    private readonly rawRows: unknown[][],
    readonly rowsRead: number,
    readonly rowsWritten: number,
  ) {}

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
      throw new Error('SQL query returned no rows');
    }
    return this.objects[0];
  }
}

const EMPTY_CURSOR = new NodeSqlCursor<Record<string, unknown>>([], [], [], 0, 0);

function execSingleStatement<T>(
  db: DatabaseSync,
  totalChangesStmt: StatementSync,
  query: string,
  params: readonly unknown[],
): NodeSqlCursor<T> {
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
    return new NodeSqlCursor<T>(cols, objects, rawRows, objects.length, rowsWritten);
  }
  const result = stmt.run(...bound);
  const written = Number(result.changes);
  return new NodeSqlCursor<T>([], [], [], 0, written);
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
      if (statements.length === 1) {
        return execSingleStatement<T>(db, totalChangesStmt, statements[0], []);
      }
      let last: NodeSqlCursor<T> = EMPTY_CURSOR as unknown as NodeSqlCursor<T>;
      for (const statement of statements) {
        last = execSingleStatement<T>(db, totalChangesStmt, statement, []);
      }
      return last;
    }
    return execSingleStatement<T>(db, totalChangesStmt, query, params);
  };

  const transaction = <T>(fn: () => T): T => {
    if (txDepth === 0) {
      db.exec('BEGIN IMMEDIATE');
      txDepth = 1;
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // SQLite may have already rolled back on certain constraint/IO errors.
        }
        throw error;
      } finally {
        txDepth = 0;
      }
    }

    const savepoint = `mosetta_sp_${txDepth}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    txDepth += 1;
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Ignore secondary rollback errors if the transaction is already aborted.
      }
      throw error;
    } finally {
      txDepth -= 1;
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    db.close();
  };

  return {
    sql: { exec },
    transaction,
    close,
  };
}

/**
 * Local project SQLite database implementing `IDatabaseRpc` over `node:sqlite`, matching
 * `ProjectDatabase` and `DevProjectDatabase` semantics without Durable Objects.
 */
export class NodeProjectDatabase implements IDatabaseRpc {
  private readonly storage: ISqlStorage;

  private readonly businessOnly: boolean;

  constructor(databaseDir: string, options: INodeProjectDatabaseOptions = {}) {
    const filePath = databaseDir === ':memory:'
      ? ':memory:'
      : path.join(databaseDir, options.fileName ?? 'dev.sqlite');
    this.storage = openNodeSqlStorage(filePath);
    this.businessOnly = options.businessOnly ?? false;
  }

  private assertBusinessOnly(): void {
    if (!this.businessOnly) return;
    const rows = this.storage.sql
      .exec<{ name: string }>('SELECT name FROM sqlite_schema WHERE type = \'table\'')
      .toArray();
    if (rows.some((row) => INTERNAL_LEGACY_TABLES.has(row.name.toLowerCase()))) {
      throw new Error('LOCAL_DATABASE_INVENTORY_REQUIRED');
    }
  }

  private run(sql: string, params: readonly unknown[]): IDatabaseQuery {
    const cursor = this.storage.sql.exec(sql, ...params);
    const rows = [...cursor.raw()];
    const { columnNames: columns, rowsRead, rowsWritten } = cursor;
    const changed = rowsWritten > 0
      ? this.storage.sql
        .exec<{ changes: number; id: number }>('SELECT changes() AS changes, last_insert_rowid() AS id')
        .one()
      : null;
    return {
      columns,
      rows,
      changes: Number(changed?.changes ?? 0),
      lastRowId: Number(changed?.id ?? 0),
      rowsRead,
      rowsWritten,
    };
  }

  query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    try {
      this.assertBusinessOnly();
      return Promise.resolve(this.run(sql, params));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    try {
      this.assertBusinessOnly();
      return Promise.resolve(
        this.storage.transaction(() => statements.map((stmt) => this.run(stmt.sql, stmt.params))),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    try {
      this.assertBusinessOnly();
      return Promise.resolve(
        this.storage.transaction(() => {
          const sql = this.storage.sql;
          sql.exec('CREATE TABLE IF NOT EXISTS _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
          const done = new Set(
            sql.exec<{ name: string }>('SELECT name FROM _mosetta_migrations').toArray().map((row) => row.name),
          );
          const applied: string[] = [];
          for (const step of migrations) {
            if (done.has(step.name)) continue;
            sql.exec(step.sql);
            sql.exec(
              'INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)',
              step.name,
              new Date().toISOString(),
            );
            applied.push(step.name);
          }
          return applied;
        }),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  listTables(): string[] {
    return this.storage.sql
      .exec<{ name: string }>('SELECT name FROM sqlite_schema WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name')
      .toArray()
      .map((row) => row.name);
  }

  reset(): void {
    this.storage.transaction(() => {
      const tables = this.listTables();
      this.storage.sql.exec('PRAGMA foreign_keys = OFF');
      try {
        for (const table of tables) {
          const escaped = table.replace(/"/g, '""');
          this.storage.sql.exec(`DROP TABLE IF EXISTS "${escaped}"`);
        }
      } finally {
        this.storage.sql.exec('PRAGMA foreign_keys = ON');
      }
    });
  }

  close(): void {
    this.storage.close();
  }
}
