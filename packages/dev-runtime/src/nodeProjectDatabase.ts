// Local project SQLite database implementing `IDatabaseRpc` over `node:sqlite`.
import path from 'node:path';
import { Errors } from '@mosetta/core';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import { DevSqlError } from './errors';
import { openNodeSqlStorage } from './nodeSqlStorage';
import type { ISqlStorage } from './nodeSqlStorage';

export interface INodeProjectDatabaseOptions {
  /** Reject legacy mixed INTERNAL tables when running under managed local content profile. */
  readonly businessOnly?: boolean;
  /** Database file name inside `databaseDir` (defaults to `dev.sqlite`). */
  readonly fileName?: string;
}

export const INTERNAL_LEGACY_TABLES: ReadonlySet<string> = new Set([
  'editor_resources',
  'editor_journal',
  'mosetta_installations',
]);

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
      throw new DevSqlError('LOCAL_DATABASE_INVENTORY_REQUIRED', 'LOCAL_DATABASE_INVENTORY_REQUIRED');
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
      return Promise.reject(Errors.toError(error));
    }
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    try {
      this.assertBusinessOnly();
      return Promise.resolve(
        this.storage.transaction(() => statements.map((stmt) => this.run(stmt.sql, stmt.params))),
      );
    } catch (error) {
      return Promise.reject(Errors.toError(error));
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
      return Promise.reject(Errors.toError(error));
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
