import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { connect, execute } from './sqlite/connection.mjs';
import { splitSqlStatements } from './sqlite/split.mjs';

export { splitSqlStatements };
export { restoreSqliteDump, SqliteDumpError } from './sqlite/dump.mjs';

function input(value, error) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return Number(value);
  if (['string', 'number', 'bigint'].includes(typeof value)) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw error('INVALID_SQL_PARAM', 'Expected a scalar or bytes as a SQL parameter');
}

function cursor({ columns = [], rows = [], written = 0n, changes, id }, error) {
  const record = row => Object.fromEntries(columns.map((name, i) => [name, row[i]]));
  return {
    columnNames: columns,
    rowsRead: rows.length,
    rowsWritten: Number(written),
    changes: written ? Number(changes) : 0,
    lastInsertRowId: written ? Number(id) : 0,
    raw: () => rows.values(),
    toArray: () => rows.map(record),
    one() {
      if (!rows.length) throw error('SQL_NO_ROWS', 'SQL query returned no rows');
      return record(rows[0]);
    },
  };
}

function storageError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function openSqlite(file, options) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = connect(file, true);
  let closed = false;
  return {
    ...bindSqlite(db, options),
    close() {
      if (!closed) db.close();
      closed = true;
    },
  };
}

// A bound adapter never closes its caller's connection or changes its PRAGMAs.
export function bindSqlite(db, { error = storageError } = {}) {
  let depth = 0;

  function exec(query, ...params) {
    const bound = params.map(value => input(value, error));
    const statements = params.length ? [query] : splitSqlStatements(query);
    let result = {};
    for (const statement of statements) result = execute(db, statement, bound, false);
    return cursor(result, error);
  }

  function transaction(callback) {
    const savepoint = db.isTransaction ? 'sql_sp_' + depth : '';
    db.exec(savepoint ? 'SAVEPOINT ' + savepoint : 'BEGIN IMMEDIATE');
    depth++;
    try {
      const result = callback();
      if (typeof result?.then === 'function') throw new TypeError('Expected a synchronous transaction callback');
      db.exec(savepoint ? 'RELEASE ' + savepoint : 'COMMIT');
      return result;
    } catch (cause) {
      // SQLite can already have aborted the transaction on a constraint error.
      if (db.isTransaction) db.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw cause;
    } finally {
      depth--;
    }
  }

  return { sql: { exec }, transaction };
}
