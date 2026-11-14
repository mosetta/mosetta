// A person's GitHub installations of the platform's app — which repositories the assistant may read
// for them. In memory for tests, over SQL for the platform (../migrations/0008_github_installations.sql).
import type { IUserRef } from './model';
import type { ISqlDatabase } from './sql';

export interface IGithubInstallation {
  readonly installationId: number;
  /** the account it is installed on (a login or an organization) */
  readonly account: string;
  readonly createdAt: string;
}

export interface IGithubInstallations {
  add(user: IUserRef, installation: IGithubInstallation): Promise<void>;
  list(user: IUserRef): Promise<IGithubInstallation[]>;
}

export class MemoryGithubInstallations implements IGithubInstallations {
  private readonly held = new Map<string, Map<number, IGithubInstallation>>();

  add(user: IUserRef, installation: IGithubInstallation): Promise<void> {
    const own = this.held.get(user.id) ?? new Map<number, IGithubInstallation>();
    own.set(installation.installationId, installation);
    this.held.set(user.id, own);
    return Promise.resolve();
  }

  list(user: IUserRef): Promise<IGithubInstallation[]> {
    return Promise.resolve([...(this.held.get(user.id)?.values() ?? [])]);
  }
}

export class SqlGithubInstallations implements IGithubInstallations {
  constructor(private readonly db: ISqlDatabase) {}

  async add(user: IUserRef, installation: IGithubInstallation): Promise<void> {
    await this.db.prepare('INSERT INTO github_installations (user_id, installation_id, account, created_at) VALUES (?, ?, ?, ?) '
      + 'ON CONFLICT (user_id, installation_id) DO UPDATE SET account = excluded.account')
      .bind(user.id, installation.installationId, installation.account, installation.createdAt).run();
  }

  async list(user: IUserRef): Promise<IGithubInstallation[]> {
    const { results } = await this.db.prepare('SELECT installation_id, account, created_at FROM github_installations WHERE user_id = ? ORDER BY created_at')
      .bind(user.id).all<{ installation_id: number; account: string; created_at: string }>();
    return results.map((row) => ({ installationId: Number(row.installation_id), account: row.account, createdAt: row.created_at }));
  }
}
