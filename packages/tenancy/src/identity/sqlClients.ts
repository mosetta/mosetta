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

/** Public client metadata is durable and cannot create interactive browser sessions. */
export class SqlIdentityOAuthClients implements IIdentityOAuthClients {
  constructor(private readonly db: ISqlDatabase) {}

  async create(client: IIdentityOAuthClient): Promise<void> {
    const valid = IdentityOAuthClients.copy(client);
    if (!valid) throw new IdentityError('INVALID_REQUEST');
    try {
      await this.db.prepare('INSERT INTO identity_oauth_clients (id, name, redirect_uris, created_at, grant_types) VALUES (?, ?, ?, ?, ?)')
        .bind(valid.id, valid.name, JSON.stringify(valid.redirectUris), valid.createdAt, JSON.stringify(valid.grantTypes)).run();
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
