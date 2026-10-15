// A project's secrets over SQL — the platform's database (D1), the same portable subset as the
// registry. The schema is in ../migrations/0006_secrets.sql.
import type { ISecretEntry, ISecretsStore } from './secrets';
import type { ISqlDatabase } from './sql';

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
