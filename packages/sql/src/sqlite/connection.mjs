import { DatabaseSync } from 'node:sqlite';
import { splitSqlStatements, statementInfo } from './split.mjs';

const counters = new WeakMap();
// Older Node passes a NULL pointer to SQLite for some empty array buffers.
const emptyBlob = new Uint8Array(1).subarray(0, 0);

export function connect(file, initialize = false) {
  const db = new DatabaseSync(file, { returnArrays: true });
  try {
    db.exec('PRAGMA foreign_keys=ON');
    if (initialize) db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function changesFor(db) {
  let counter = counters.get(db);
  if (!counter) {
    counter = db.prepare('SELECT total_changes(), changes(), last_insert_rowid()');
    counter.setReturnArrays(true);
    counter.setReadBigInts(true);
    counters.set(db, counter);
  }
  return counter;
}

function typed(db, value) {
  if (value === null) return value;
  if (typeof value === 'string') {
    if (value.includes('\0') && db.prepare('SELECT char(65,0,66)').get()[0].length !== 3) {
      throw new TypeError('This Node.js version truncates SQLite text at NUL. Use bytes instead');
    }
    return value;
  }
  if (typeof value === 'bigint' && BigInt.asIntN(64, value) === value) return value;
  if (Number.isSafeInteger(value)) return BigInt(value);
  if (Number.isFinite(value) && !Number.isInteger(value)) return value;
  if (value instanceof Uint8Array && value.buffer instanceof ArrayBuffer) return value;
  throw new TypeError('Invalid SQL value');
}

export function execute(db, sql, params, strict) {
  const stmt = db.prepare(sql);
  // SQLite prepare() silently consumes only the first statement. Check the
  // actual parser boundary, including trigger bodies, before any side effects.
  if (splitSqlStatements(sql.slice(stmt.sourceSQL.length)).length) {
    throw new TypeError('Expected one SQL statement');
  }
  const insert = strict && statementInfo(stmt.sourceSQL, params.length);
  const columns = stmt.columns().map(column => column.name);
  // The host may also prepare statements on a connection that returns objects.
  stmt.setReturnArrays(true);
  stmt.setReadBigInts(strict);
  const bound = params.map(input => {
    const value = strict ? typed(db, input) : input;
    return value instanceof Uint8Array && !value.length ? emptyBlob : value;
  });
  const counter = changesFor(db);
  const before = counter.get()[0];
  const rows = stmt.all(...bound);
  const [after, changes, id] = counter.get();
  const written = after - before;
  if (!strict) return { columns, rows, written, changes, id };
  return {
    columns, rows: rows.map(row => row.map(value => value instanceof Uint8Array ? Buffer.from(value) : value)),
    affected: written ? changes : 0n, lastInsertId: insert ? id : null, replicationIndex: null,
  };
}
