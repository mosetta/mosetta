// Access from a program over SQL — the same database as the project registry (D1 in production),
// the same portable subset (`?` placeholders, `DELETE … RETURNING`, text timestamps). The schema is
// in ../migrations.
import type { IPerson, IUserRef } from './model';
import type { IAccessRegistry, IAccessToken, ICreateSignInInput, ICreateTokenInput, ISignInRequest, TSignInTake } from './access';
import type { IRegistryClock } from './memory';
import type { ISqlDatabase } from './sql';

interface ITokenRow {
  id: string;
  user_id: string;
  via: string;
  login: string;
  label: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  scope?: string | null;
}

interface IRequestRow {
  user_code: string;
  label: string;
  created_at: string;
  expires_at: string;
  approved_by: string | null;
  approved_via: string | null;
  approved_login: string | null;
}

/** a token and whose it is, as they are called now */
const TOKENS = 'SELECT t.id, t.user_id, u.via, u.login, t.label, t.created_at, t.expires_at, t.last_used_at, t.scope FROM access_tokens t JOIN users u ON u.id = t.user_id';
/** a sign-in request and who approved it */
const REQUESTS = 'SELECT r.user_code, r.label, r.created_at, r.expires_at, r.approved_by, u.via AS approved_via, u.login AS approved_login FROM sign_in_requests r LEFT JOIN users u ON u.id = r.approved_by';

const tokenOf = (row: ITokenRow): IAccessToken => ({
  id: row.id,
  user: { id: row.user_id, via: row.via, login: row.login },
  label: row.label,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  lastUsedAt: row.last_used_at,
  ...(row.scope ? { scope: row.scope } : {}),
});

const requestOf = (row: IRequestRow): ISignInRequest => ({
  userCode: row.user_code,
  label: row.label,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  approvedBy: row.approved_by !== null && row.approved_via !== null && row.approved_login !== null ? { id: row.approved_by, via: row.approved_via, login: row.approved_login } : null,
});

const changed = (result: { meta: { changes?: number } }): number => Number(result.meta.changes ?? 0);

/** a unique-constraint failure, whatever the engine calls it */
const isUniqueViolation = (e: unknown): boolean => /unique/i.test(String((e as Error)?.message ?? e));

export class SqlAccess implements IAccessRegistry {
  private readonly now: () => string;

  private readonly newId: () => string;

  constructor(private readonly db: ISqlDatabase, { now = () => new Date().toISOString(), newId = () => crypto.randomUUID() }: IRegistryClock = {}) {
    this.now = now;
    this.newId = newId;
  }

  async createToken(input: ICreateTokenInput): Promise<IAccessToken> {
    const { id, via, login } = input.user;
    const token: IAccessToken = {
      id: this.newId(), user: { id, via, login }, label: input.label, createdAt: this.now(), expiresAt: input.expiresAt, lastUsedAt: null,
      ...(input.scope ? { scope: input.scope } : {}),
    };
    await this.db.prepare('INSERT INTO access_tokens (id, hash, user_id, label, created_at, expires_at, scope) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(token.id, input.hash, id, token.label, token.createdAt, token.expiresAt, input.scope ?? null).run();
    return token;
  }

  async tokensOf(user: IUserRef): Promise<IAccessToken[]> {
    const { results } = await this.db.prepare(`${TOKENS} WHERE t.user_id = ? ORDER BY t.created_at DESC, t.id`).bind(user.id).all<ITokenRow>();
    return results.map(tokenOf);
  }

  async tokenByHash(hash: string): Promise<IAccessToken | null> {
    const row = await this.db.prepare(`${TOKENS} WHERE t.hash = ?`).bind(hash).first<ITokenRow>();
    return row ? tokenOf(row) : null;
  }

  async touchToken(id: string, at: string): Promise<void> {
    await this.db.prepare('UPDATE access_tokens SET last_used_at = ? WHERE id = ?').bind(at, id).run();
  }

  async revokeToken(user: IUserRef, id: string): Promise<boolean> {
    return changed(await this.db.prepare('DELETE FROM access_tokens WHERE id = ? AND user_id = ?').bind(id, user.id).run()) > 0;
  }

  async createSignInRequest(input: ICreateSignInInput): Promise<boolean> {
    const createdAt = this.now();
    // the expired ones go on the way: the table holds only what can still be approved
    await this.db.prepare('DELETE FROM sign_in_requests WHERE expires_at <= ?').bind(createdAt).run();
    try {
      await this.db.prepare('INSERT INTO sign_in_requests (user_code, poll_hash, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(input.userCode, input.pollHash, input.label, createdAt, input.expiresAt).run();
      return true;
    } catch (e) {
      if (isUniqueViolation(e)) return false;
      throw e;
    }
  }

  async signInRequest(userCode: string, now: string): Promise<ISignInRequest | null> {
    const row = await this.db.prepare(`${REQUESTS} WHERE r.user_code = ? AND r.expires_at > ?`).bind(userCode, now).first<IRequestRow>();
    return row ? requestOf(row) : null;
  }

  async approveSignInRequest(userCode: string, user: IPerson, now: string): Promise<boolean> {
    const result = await this.db.prepare(
      'UPDATE sign_in_requests SET approved_by = ? WHERE user_code = ? AND expires_at > ? AND approved_by IS NULL',
    ).bind(user.id, userCode, now).run();
    return changed(result) > 0;
  }

  async takeSignInRequest(pollHash: string, now: string): Promise<TSignInTake> {
    const row = await this.db.prepare('SELECT expires_at, approved_by FROM sign_in_requests WHERE poll_hash = ?')
      .bind(pollHash).first<{ expires_at: string; approved_by: string | null }>();
    if (!row) return { status: 'unknown' };
    if (row.expires_at <= now) {
      await this.db.prepare('DELETE FROM sign_in_requests WHERE poll_hash = ?').bind(pollHash).run();
      return { status: 'unknown' };
    }
    if (row.approved_by === null) return { status: 'pending' };
    // taken once: of two polls at the same moment, one deletes it and gets the answer
    const taken = await this.db.prepare(
      'DELETE FROM sign_in_requests WHERE poll_hash = ? AND approved_by IS NOT NULL RETURNING approved_by, label',
    ).bind(pollHash).first<{ approved_by: string; label: string }>();
    if (!taken) return { status: 'unknown' };
    const by = await this.db.prepare('SELECT id, via, login FROM users WHERE id = ?').bind(taken.approved_by).first<{ id: string; via: string; login: string }>();
    return by ? { status: 'approved', user: { id: by.id, via: by.via, login: by.login }, label: taken.label } : { status: 'unknown' };
  }
}
