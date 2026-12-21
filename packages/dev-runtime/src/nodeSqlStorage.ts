import { openSqlite } from '@mosetta/sql/sqlite';
import type { SqliteStorage } from '@mosetta/sql/sqlite';
import { DevSqlError } from './errors';

export { splitSqlStatements } from '@mosetta/sql/sqlite';
export type { SqliteCursor as ISqlCursor, SqliteStorage as ISqlStorage } from '@mosetta/sql/sqlite';
export { NodeProjectDatabase } from './nodeProjectDatabase';
export type { INodeProjectDatabaseOptions } from './nodeProjectDatabase';

/** Keep the existing file layout and public error codes of local projects. */
export function openNodeSqlStorage(filePath: string): SqliteStorage {
  return openSqlite(filePath, { error: (code, message) => new DevSqlError(code, message) });
}
