import type { IDatabaseQuery, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import { ProjectDatabase } from './database';
import { WorkerdDatabaseError } from './errors';

// Exact legacy INTERNAL inventory. This is a plane admission check, never a SQL parser/filter.
const INTERNAL_TABLES = ['editor_resources', 'editor_journal', 'mosetta_installations'];

/**
 * Keeps the old local namespace and all its files. Mixed legacy databases remain closed until
 * an offline operator conserves and selectively migrates INTERNAL history. No runtime adoption,
 * copy, rename, drop or blank replacement of the developer's business database is performed.
 */
export class DevProjectDatabase extends ProjectDatabase {
  private businessOnly(): void {
    const rows = this.ctx.storage.sql
      .exec<{ name: string }>('SELECT name FROM sqlite_schema WHERE type=\'table\'')
      .toArray();
    if (rows.some((row) => INTERNAL_TABLES.includes(row.name.toLowerCase()))) {
      throw new WorkerdDatabaseError('LOCAL_DATABASE_INVENTORY_REQUIRED', 'LOCAL_DATABASE_INVENTORY_REQUIRED');
    }
  }

  override query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    this.businessOnly();
    return super.query(sql, params);
  }

  override batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    this.businessOnly();
    return super.batch(statements);
  }

  override migrate(migrations: readonly IMigration[]): Promise<string[]> {
    this.businessOnly();
    return super.migrate(migrations);
  }
}
