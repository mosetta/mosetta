import { constants, DatabaseSync } from 'node:sqlite';
import { DevArchiveError } from './devArchiveError';
import { INTERNAL_LEGACY_TABLES } from './nodeProjectDatabase';

const databasePragmas = new Set(['foreign_keys', 'defer_foreign_keys', 'user_version', 'application_id']);
const fileFunctions = new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer']);
const virtualModules = new Set(['fts3', 'fts4', 'fts5', 'rtree', 'rtree_i32']);

/** Restores a dump into a new business database under an import's private staging directory. */
export function restoreDevArchiveDatabase(file: string, dump: Uint8Array): void {
  const db = new DatabaseSync(file);
  try {
    if (typeof db.setAuthorizer !== 'function') {
      throw new DevArchiveError('Restoring an application database requires Node.js 24.10 or later');
    }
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
    db.exec(new TextDecoder('utf-8', { fatal: true }).decode(dump));
    if (db.isTransaction) throw new DevArchiveError('Archived application database has an unfinished transaction');
    db.setAuthorizer(null);
    const tables = db.prepare('SELECT name FROM sqlite_schema WHERE type=\'table\'').all();
    if (tables.some(({ name }) => INTERNAL_LEGACY_TABLES.has(String(name).toLowerCase()))) {
      throw new DevArchiveError('Application database archive contains managed platform tables');
    }
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new DevArchiveError('Archived application database failed integrity checks');
  } finally {
    db.close();
  }
}
