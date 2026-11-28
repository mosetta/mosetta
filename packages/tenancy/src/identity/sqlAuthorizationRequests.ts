import { IdentityAuthorizationRequests, IdentityError } from '@mosetta/identity';
import type { IIdentityAuthorizationRequest, IIdentityAuthorizationRequests, IIdentityConsentTemplate, IIdentityConsentView } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';

interface IRequestRow {
  hash: string;
  mode: 'browser' | 'program';
  client_id: string;
  redirect_uri: string;
  challenge: string;
  state: string;
  label: string;
  resource: string | null;
  browser_project_id: string | null;
  created_at: number;
  expires_at: number;
  person_id: string | null;
  session_id: string | null;
  templates: string | null;
}

export class SqlIdentityAuthorizationRequests implements IIdentityAuthorizationRequests {
  constructor(private readonly db: ISqlDatabase) {}

  private static request(row: IRequestRow): IIdentityAuthorizationRequest {
    const view = row.person_id === null ? null : IdentityAuthorizationRequests.view({ personId: row.person_id,
      sessionId: row.session_id ?? '', templates: JSON.parse(row.templates ?? 'null') as IIdentityConsentTemplate[] });
    if (row.person_id !== null && !view) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { hash: row.hash, mode: row.mode, clientId: row.client_id, redirectUri: row.redirect_uri, challenge: row.challenge,
      state: row.state, label: row.label, ...(row.resource === null ? {} : { resource: row.resource }),
      ...(row.browser_project_id === null ? {} : { browserProjectId: row.browser_project_id }),
      createdAt: row.created_at, expiresAt: row.expires_at, view };
  }

  async create(request: IIdentityAuthorizationRequest): Promise<void> {
    if (request.view !== null) throw new IdentityError('INVALID_REQUEST');
    try {
      await this.db.batch([
        this.db.prepare('DELETE FROM identity_authorization_requests WHERE expires_at <= ?').bind(request.createdAt),
        this.db.prepare('INSERT INTO identity_authorization_requests '
          + '(hash, mode, client_id, redirect_uri, challenge, state, label, resource, created_at, expires_at, browser_project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(request.hash, request.mode, request.clientId, request.redirectUri, request.challenge, request.state, request.label,
            request.resource ?? null, request.createdAt, request.expiresAt, request.browserProjectId ?? null),
      ]);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async read(hash: string, now: number): Promise<IIdentityAuthorizationRequest | null> {
    try {
      const row = await this.db.prepare('SELECT * FROM identity_authorization_requests WHERE hash = ? AND expires_at > ?').bind(hash, now).first<IRequestRow>();
      return row ? SqlIdentityAuthorizationRequests.request(row) : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async bind(hash: string, view: IIdentityConsentView, now: number): Promise<IIdentityAuthorizationRequest | null> {
    const valid = IdentityAuthorizationRequests.view(view);
    if (!valid) throw new IdentityError('INVALID_REQUEST');
    try {
      await this.db.prepare('UPDATE identity_authorization_requests SET person_id = ?, session_id = ?, templates = ? '
        + 'WHERE hash = ? AND person_id IS NULL AND session_id IS NULL AND expires_at > ?')
        .bind(valid.personId, valid.sessionId, JSON.stringify(valid.templates), hash, now).run();
      const row = await this.read(hash, now);
      return row?.view?.personId === valid.personId && row.view.sessionId === valid.sessionId ? row : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async take(
    ...args: [hash: string, personId: string, sessionId: string, now: number]
  ): Promise<IIdentityAuthorizationRequest | null> {
    const [hash, personId, sessionId, now] = args;
    try {
      const row = await this.db.prepare('DELETE FROM identity_authorization_requests WHERE hash = ? AND person_id = ? AND session_id = ? AND expires_at > ? RETURNING *')
        .bind(hash, personId, sessionId, now).first<IRequestRow>();
      return row ? SqlIdentityAuthorizationRequests.request(row) : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
