// Node.js 22+ `node:sqlite` (DatabaseSync) entrypoint for `@mosetta/sqlite-http/node`.
// Exported strictly from `@mosetta/sqlite-http/node` so Web/Edge/Deno bundles importing the
// default entrypoint or `@mosetta/sqlite-http/hrana` never reference `node:sqlite`.
export {
  SqliteHttpError,
  SqliteMigrationError,
  SqliteValidationError,
} from './errors';
export type {
  ISqliteMigrationErrorOptions,
  ISqliteValidationErrorOptions,
} from './errors';
export {
  NodeSqliteDatabase,
  NodeSqliteDatabaseRpc,
  NodeSqliteStatement,
} from './nodeSqliteDatabase';
export type { INodeSqliteOptions } from './nodeSqliteDatabase';
export { NodeSqliteProjectPool } from './nodeSqliteProjectPool';
export type { INodeSqliteProjectPoolOptions } from './nodeSqliteProjectPool';
