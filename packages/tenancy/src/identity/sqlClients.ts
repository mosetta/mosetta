import { IdentityError, IdentityOAuthClients } from '@mosetta/identity';
import type { IIdentityOAuthClient, IIdentityOAuthClients } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';

interface IClientRow {
  id: string;
  name: string;
  redirect_uris: string;
  created_at: number;
  grant_types: string;
}

const UNUSED_REGISTRATION_SECONDS = 30 * 86400;

/** Reclaim a bounded page of old registrations without disrupting an active authorization or program. */
export class SqlIdentityOAuthClients implements IIdentityOAuthClients {
  constructor(private readonly db: ISqlDatabase) {}

  async create(client: IIdentityOAuthClient): Promise<void> {
    const valid = IdentityOAuthClients.copy(client);
    if (!valid) throw new IdentityError('INVALID_REQUEST');
    try {
      const { results } = await this.db.prepare('SELECT id FROM identity_oauth_clients WHERE COALESCE(retention_checked_at, created_at) <= ? '
        + 'ORDER BY COALESCE(retention_checked_at, created_at), id LIMIT 32').bind(valid.createdAt - UNUSED_REGISTRATION_SECONDS).all<{ id: string }>();
      const insert = this.db.prepare('INSERT INTO identity_oauth_clients (id, name, redirect_uris, created_at, grant_types) VALUES (?, ?, ?, ?, ?)')
        .bind(valid.id, valid.name, JSON.stringify(valid.redirectUris), valid.createdAt, JSON.stringify(valid.grantTypes));
      if (!results.length) {
        await insert.run();
        return;
      }
      const ids = JSON.stringify(results.map((row) => row.id));
      await this.db.batch([
        this.db.prepare('DELETE FROM identity_devices WHERE client_id IN (SELECT value FROM json_each(?)) AND expires_at <= ?').bind(ids, valid.createdAt),
        this.db.prepare(`DELETE FROM identity_oauth_clients WHERE id IN (SELECT value FROM json_each(?))
AND NOT EXISTS (SELECT 1 FROM identity_devices WHERE client_id = identity_oauth_clients.id)
AND NOT EXISTS (SELECT 1 FROM identity_authorization_requests WHERE client_id = identity_oauth_clients.id AND expires_at > ?)
AND NOT EXISTS (SELECT 1 FROM identity_codes WHERE client_id = identity_oauth_clients.id AND expires_at > ?)
AND NOT EXISTS (SELECT 1 FROM identity_sessions WHERE client_id = identity_oauth_clients.id AND revoked_at IS NULL AND expires_at > ?)`)
          .bind(ids, valid.createdAt, valid.createdAt, valid.createdAt),
        this.db.prepare('UPDATE identity_oauth_clients SET retention_checked_at = ? WHERE id IN (SELECT value FROM json_each(?))').bind(valid.createdAt, ids),
        insert,
      ]);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async read(id: string): Promise<IIdentityOAuthClient | null> {
    try {
      const row = await this.db.prepare('SELECT * FROM identity_oauth_clients WHERE id = ?').bind(id).first<IClientRow>();
      if (!row) return null;
      return IdentityOAuthClients.copy({ id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as unknown, createdAt: row.created_at,
        grantTypes: JSON.parse(row.grant_types) as unknown });
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
