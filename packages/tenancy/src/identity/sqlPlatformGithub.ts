import { IdentityError } from '@mosetta/identity';
import type { IGithubInstallation } from '../github';
import type { ISqlDatabase } from '../sql';
import { PLATFORM_INTERACTIVE_GUARD, platformInteractiveValues } from './sqlPlatformGuard';
import type { IPlatformInteractiveActor, TPlatformIo } from './sqlPlatformGuard';

/** Self-only Root store. Application code cannot select a person or submit an installation proof. */
export class SqlPlatformGithub {
  constructor(private readonly database: ISqlDatabase, private readonly actor: IPlatformInteractiveActor, private readonly io: TPlatformIo) {}

  /** Only Root's completed GitHub OAuth/userInstallations flow calls this method. */
  async add(installation: IGithubInstallation): Promise<void> {
    if (!Number.isSafeInteger(installation.installationId) || installation.installationId < 1
      || typeof installation.account !== 'string' || installation.account.length > 256
      || typeof installation.createdAt !== 'string' || !Number.isFinite(Date.parse(installation.createdAt))) throw new IdentityError('INVALID_REQUEST');
    try {
      const result = await this.io(() => this.database.prepare(`INSERT INTO github_installations(user_id, installation_id, account, created_at)
        SELECT ?, ?, ?, ? WHERE ${PLATFORM_INTERACTIVE_GUARD}
        ON CONFLICT (user_id, installation_id) DO UPDATE SET account = excluded.account`)
        .bind(this.actor.proof.personId, installation.installationId, installation.account, installation.createdAt, ...platformInteractiveValues(this.actor)).run());
      if (result.meta.changes !== 1) throw new IdentityError('INVALID_PASS');
    } catch (error) {
      // An ambiguous committed addition is not automatically repeated.
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async list(): Promise<IGithubInstallation[]> {
    try {
      const row = await this.io(() => this.database.prepare(`SELECT
        (SELECT json_group_array(json_object('installationId', installation_id, 'account', account, 'createdAt', created_at))
          FROM (SELECT * FROM github_installations WHERE user_id = ? ORDER BY created_at, installation_id)) AS installations
        WHERE ${PLATFORM_INTERACTIVE_GUARD}`)
        .bind(this.actor.proof.personId, ...platformInteractiveValues(this.actor)).first<{ installations: string }>());
      if (!row) throw new IdentityError('INVALID_PASS');
      return JSON.parse(row.installations) as IGithubInstallation[];
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
