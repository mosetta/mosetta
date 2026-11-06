// A project's secrets over SQL — the platform's database (D1), or any SQL a host of its own keeps
// (SQLite, Postgres): the same portable subset. The table is SECRETS_TABLE_SQL (the platform's
// registry migration 0006 creates the same, with its reference to the projects).
import type { ISecretEntry, ISecretsStore } from './projectSecrets';

/** what the store needs of a database — D1's shape, which a SQLite or Postgres driver is wrapped to */
export interface ISqlStatement {
  bind(...values: unknown[]): ISqlStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}

export interface ISqlDatabase {
  prepare(sql: string): ISqlStatement;
  /** the statements in one transaction: all apply, or none */
  batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]>;
}

/** the table, for a host of its own to create */
export const SECRETS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS project_secrets (
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (project_id, scope, name)
)`;

interface ISecretRow {
  scope: string;
  name: string;
  value: string;
  is_secret: number;
  key_version: number;
  updated_at: string;
  updated_by: string | null;
}

const COLUMNS = 'scope, name, value, is_secret, key_version, updated_at, updated_by';

const entryOf = (row: ISecretRow): ISecretEntry => ({
  scope: row.scope,
  name: row.name,
  secret: Number(row.is_secret) === 1,
  value: row.value,
  keyVersion: Number(row.key_version),
  updatedAt: row.updated_at,
  updatedBy: row.updated_by,
});

export class SqlSecrets implements ISecretsStore {
  constructor(private readonly db: ISqlDatabase) {}

  async list(projectId: string): Promise<ISecretEntry[]> {
    const { results } = await this.db.prepare(`SELECT ${COLUMNS} FROM project_secrets WHERE project_id = ?`).bind(projectId).all<ISecretRow>();
    return results.map(entryOf);
  }

  async put(projectId: string, entry: ISecretEntry): Promise<void> {
    await this.db.prepare(
      'INSERT INTO project_secrets (project_id, scope, name, value, is_secret, key_version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
      + 'ON CONFLICT (project_id, scope, name) DO UPDATE SET value = excluded.value, is_secret = excluded.is_secret, '
      + 'key_version = excluded.key_version, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
    ).bind(projectId, entry.scope, entry.name, entry.value, entry.secret ? 1 : 0, entry.keyVersion, entry.updatedAt, entry.updatedBy).run();
  }

  async remove(projectId: string, scope: string, name: string): Promise<boolean> {
    const result = await this.db.prepare('DELETE FROM project_secrets WHERE project_id = ? AND scope = ? AND name = ?').bind(projectId, scope, name).run();
    return Number(result.meta.changes ?? 0) > 0;
  }

  async lookup(projectId: string, name: string, scopes: readonly string[]): Promise<ISecretEntry[]> {
    if (!scopes.length) return [];
    const { results } = await this.db.prepare(
      `SELECT ${COLUMNS} FROM project_secrets WHERE project_id = ? AND name = ? AND scope IN (${scopes.map(() => '?').join(', ')})`,
    ).bind(projectId, name, ...scopes).all<ISecretRow>();
    return results.map(entryOf);
  }
}
