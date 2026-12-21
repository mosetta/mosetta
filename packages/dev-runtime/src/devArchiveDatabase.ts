import { restoreSqliteDump, SqliteDumpError } from '@mosetta/sql/sqlite';
import { DevArchiveError } from './devArchiveError';
import { INTERNAL_LEGACY_TABLES } from './nodeProjectDatabase';

/** Restore a dump only into the import's private staging directory. */
export function restoreDevArchiveDatabase(file: string, dump: Uint8Array): void {
  try {
    const tables = restoreSqliteDump(file, dump);
    if (tables.some((name) => INTERNAL_LEGACY_TABLES.has(name.toLowerCase()))) {
      throw new DevArchiveError('Application database archive contains managed platform tables');
    }
  } catch (error) {
    if (error instanceof SqliteDumpError) throw new DevArchiveError(error.message);
    throw error;
  }
}
