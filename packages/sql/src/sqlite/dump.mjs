import { closeSync, openSync } from 'node:fs';
import { constants, DatabaseSync } from 'node:sqlite';

const databasePragmas = new Set(['foreign_keys', 'defer_foreign_keys', 'user_version', 'application_id']);
const fileFunctions = new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer']);
const virtualModules = new Set(['fts3', 'fts4', 'fts5', 'rtree', 'rtree_i32']);

export class SqliteDumpError extends Error {}

export function restoreSqliteDump(file, dump) {
  if (typeof DatabaseSync.prototype.setAuthorizer !== 'function') {
    throw new SqliteDumpError('Restoring a database requires Node.js 24.10 or later');
  }
  const script = new TextDecoder('utf-8', { fatal: true }).decode(dump);
  if (script.includes('\0')) throw new SqliteDumpError('Unexpected NUL in SQL dump');
  closeSync(openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    db.setAuthorizer((...args) => {
      const [action, first, second, database] = args;
      if (action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH || (database && database !== 'main')) {
        return constants.SQLITE_DENY;
      }
      if (action === constants.SQLITE_PRAGMA && !databasePragmas.has((first ?? '').toLowerCase())) return constants.SQLITE_DENY;
      if (action === constants.SQLITE_FUNCTION && fileFunctions.has((second ?? '').toLowerCase())) return constants.SQLITE_DENY;
      if (action === constants.SQLITE_CREATE_VTABLE && !virtualModules.has((second ?? '').toLowerCase())) return constants.SQLITE_DENY;
      return constants.SQLITE_OK;
    });
    db.exec(script);
    if (db.isTransaction) throw new SqliteDumpError('SQL dump has an unfinished transaction');
    db.setAuthorizer(null);
    const tables = db.prepare('SELECT name FROM sqlite_schema WHERE type=\'table\'').all();
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new SqliteDumpError('SQLite integrity check failed');
    return tables.map(row => row.name);
  } finally {
    db.close();
  }
}
