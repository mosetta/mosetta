import { COMMON_SCOPE } from '@mosetta/server-action/access';
import { folded, limitOf, userIdOf } from '../model';
import type { IIdentity, IProjectRecord, IUserRecord, IUserRef } from '../model';
import { ScopeFields } from '../scopes';
import type { IProjectScope, IScopeFields, TScopeDeleteResult, TScopeWriteResult } from '../scopes';
import type { IProjectRoleState } from '../roleChanges';
import { TenancyStorageError } from '../errors';
import { SqlHelpers } from './database';
import type { ISqlDatabase } from './database';
import { SqlRegistryMappers, USER_COLUMNS } from './mappers';
import type { IScopeRow, IUserRow } from './mappers';

export interface ISqlUserAndScopePorts {
  readonly db: ISqlDatabase;
  readonly now: () => string;
  readonly newId: () => string;
  readonly byId: (id: string) => Promise<IProjectRecord | null>;
  readonly roleState: (projectId: string) => Promise<IProjectRoleState | null>;
}

export interface ISqlUpdateScopeInput {
  readonly projectId: string;
  readonly scopeId: string;
  readonly revision: number;
  readonly fields: IScopeFields;
  readonly accessRevision?: number;
}

export interface ISqlDeleteScopeInput {
  readonly projectId: string;
  readonly scopeId: string;
  readonly revision: number;
  readonly accessRevision?: number;
}

const SCOPE_SELECT_COLUMNS = 'project_id, id, title, description, revision, created_at, '
  + '(SELECT COUNT(*) FROM resource_ownership ro WHERE ro.project_id = project_scopes.project_id AND ro.scope_id = project_scopes.id AND ro.state = \'live\') AS resource_count';

/** SQL storage for project scopes and registry user/identity records. */
export class SqlUserAndScopeStore {
  static readonly userStatement = `SELECT ${USER_COLUMNS} FROM users WHERE id = ?`;

  constructor(private readonly ports: ISqlUserAndScopePorts) {}

  async scopes(projectId: string): Promise<IProjectScope[]> {
    const { results } = await this.ports.db.prepare(`SELECT ${SCOPE_SELECT_COLUMNS} FROM project_scopes WHERE project_id = ?`)
      .bind(projectId).all<IScopeRow>();
    return ScopeFields.sorted(results.map(SqlRegistryMappers.scopeOf));
  }

  async scope(projectId: string, scopeId: string): Promise<IProjectScope | null> {
    const row = await this.ports.db.prepare(`SELECT ${SCOPE_SELECT_COLUMNS} FROM project_scopes WHERE project_id = ? AND id = ?`)
      .bind(projectId, scopeId).first<IScopeRow>();
    return row ? SqlRegistryMappers.scopeOf(row) : null;
  }

  async createScope(projectId: string, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return { ok: false, code: 'INVALID_SCOPE' };
    const id = ScopeFields.idOf(this.ports.newId());
    const row = await this.ports.db.prepare(
      'INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) '
      + 'SELECT ?, ?, ?, ?, ?, 1, ? WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?) '
      + 'AND (? IS NULL OR EXISTS (SELECT 1 FROM project_access_versions WHERE project_id = ? AND revision = ?)) '
      + 'ON CONFLICT DO NOTHING RETURNING project_id, id, title, description, revision, created_at',
    ).bind(
      projectId, id, normalized.title, normalized.key, normalized.description, this.ports.now(), projectId,
      accessRevision ?? null, projectId, accessRevision ?? null,
    ).first<IScopeRow>();
    if (row) return { ok: true, scope: SqlRegistryMappers.scopeOf({ ...row, resource_count: 0 }) };
    if (!await this.ports.byId(projectId)) return { ok: false, code: 'NO_PROJECT' };
    if (accessRevision !== undefined && (await this.ports.roleState(projectId))?.revision !== accessRevision) return { ok: false, code: 'CONFLICT' };
    return { ok: false, code: await this.scope(projectId, id) ? 'CONFLICT' : 'TITLE_TAKEN' };
  }

  async updateScope(input: ISqlUpdateScopeInput): Promise<TScopeWriteResult> {
    const { projectId, scopeId, revision, fields, accessRevision } = input;
    const normalized = ScopeFields.of(fields);
    if (!normalized) return { ok: false, code: 'INVALID_SCOPE' };
    if (!Number.isSafeInteger(revision) || revision < 1) return { ok: false, code: 'CONFLICT' };
    try {
      const row = await this.ports.db.prepare(
        'UPDATE project_scopes SET title = ?, title_key = ?, description = ?, revision = revision + 1 '
        + 'WHERE project_id = ? AND id = ? AND revision = ? '
        + 'AND (? IS NULL OR EXISTS (SELECT 1 FROM project_access_versions WHERE project_id = ? AND revision = ?)) '
        + 'RETURNING project_id, id, title, description, revision, created_at',
      ).bind(
        normalized.title, normalized.key, normalized.description, projectId, scopeId, revision,
        accessRevision ?? null, projectId, accessRevision ?? null,
      ).first<IScopeRow>();
      if (row) {
        const countRow = await this.ports.db.prepare(
          'SELECT COUNT(*) AS count FROM resource_ownership WHERE project_id = ? AND scope_id = ? AND state = \'live\'',
        ).bind(projectId, scopeId).first<{ count: number }>();
        return { ok: true, scope: SqlRegistryMappers.scopeOf({ ...row, resource_count: Number(countRow?.count ?? 0) }) };
      }
    } catch (error) {
      if (SqlHelpers.isUniqueViolation(error)) return { ok: false, code: 'TITLE_TAKEN' };
      throw error;
    }
    return { ok: false, code: await this.scope(projectId, scopeId) ? 'CONFLICT' : 'NOT_FOUND' };
  }

  async deleteScope(input: ISqlDeleteScopeInput): Promise<TScopeDeleteResult> {
    const { projectId, scopeId, revision, accessRevision } = input;
    if (scopeId === COMMON_SCOPE) return { ok: false, code: 'PROTECTED_SCOPE' };
    if (!Number.isSafeInteger(revision) || revision < 1) return { ok: false, code: 'CONFLICT' };
    const deleted = await this.ports.db.prepare(
      'DELETE FROM project_scopes WHERE project_id = ? AND id = ? AND id <> ? AND revision = ? '
      + 'AND (? IS NULL OR EXISTS (SELECT 1 FROM project_access_versions WHERE project_id = ? AND revision = ?)) '
      + 'AND NOT EXISTS (SELECT 1 FROM resource_ownership ro WHERE ro.project_id = project_scopes.project_id AND ro.scope_id = project_scopes.id AND ro.state = \'live\') '
      + 'AND NOT EXISTS (SELECT 1 FROM project_roles r, json_each(r.allowances) a WHERE r.project_id = project_scopes.project_id AND json_extract(a.value, \'$.scopeId\') = project_scopes.id) '
      + 'RETURNING id',
    ).bind(
      projectId, scopeId, COMMON_SCOPE, revision,
      accessRevision ?? null, projectId, accessRevision ?? null,
    ).first<{ id: string }>();
    if (deleted) return { ok: true, scopeId: deleted.id };
    const existing = await this.scope(projectId, scopeId);
    if (!existing) return { ok: false, code: await this.ports.byId(projectId) ? 'NOT_FOUND' : 'NO_PROJECT' };
    if (existing.revision !== revision) return { ok: false, code: 'CONFLICT' };
    if (accessRevision !== undefined && (await this.ports.roleState(projectId))?.revision !== accessRevision) return { ok: false, code: 'CONFLICT' };
    return { ok: false, code: 'SCOPE_IN_USE' };
  }

  async signIn(identity: IIdentity): Promise<IUserRecord> {
    const issuer = identity.issuer;
    const login = folded(identity.login);
    const { subject } = identity;
    const at = this.ports.now();
    const known = () => this.ports.db.prepare('SELECT user_id, login FROM identities WHERE issuer = ? AND subject = ?')
      .bind(issuer, subject).first<{ user_id: string; login: string }>();
    let held = await known();
    if (!held) {
      try {
        // Only the exact verified issuer/subject pair identifies a person. Display names never do.
        const id = userIdOf(this.ports.newId());
        await this.ports.db.batch([
          this.ports.db.prepare('INSERT INTO users (id, via, login, project_limit, created_at) VALUES (?, ?, ?, NULL, ?)').bind(id, issuer, login, at),
          this.ports.db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, issuer, subject, login, at),
        ]);
      } catch (error) {
        // The same sign-in arriving twice: the other request created the identity.
        if (!SqlHelpers.isUniqueViolation(error)) throw error;
      }
      held = await known();
      if (!held) {
        throw new TenancyStorageError(`the registry kept no identity for ${issuer}:${login}`, {
          details: { issuer, login },
        });
      }
    }
    // How they are called now, and that they came.
    await this.ports.db.batch([
      this.ports.db.prepare('UPDATE identities SET login = ?, seen_at = ? WHERE issuer = ? AND subject = ?').bind(login, at, issuer, subject),
      this.ports.db.prepare('UPDATE users SET via = ?, login = ? WHERE id = ?').bind(issuer, login, held.user_id),
    ]);
    return (await this.user({ id: held.user_id }))!;
  }

  async personAt(issuer: string, login: string): Promise<IUserRecord> {
    const at = folded(issuer);
    const name = folded(login);
    // Whoever signed in under it last — else the one awaiting a first sign-in under it.
    const found = await this.ports.db.prepare(
      'SELECT user_id FROM identities WHERE issuer = ? AND login = ? ORDER BY COALESCE(seen_at, \'\') DESC, created_at, user_id LIMIT 1',
    ).bind(at, name).first<{ user_id: string }>();
    if (found) return (await this.user({ id: found.user_id }))!;
    const id = userIdOf(this.ports.newId());
    const now = this.ports.now();
    await this.ports.db.batch([
      this.ports.db.prepare('INSERT INTO users (id, via, login, project_limit, created_at) VALUES (?, ?, ?, NULL, ?)').bind(id, at, name, now),
      this.ports.db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (?, ?, NULL, ?, ?)').bind(id, at, name, now),
    ]);
    return (await this.user({ id }))!;
  }

  async user(user: IUserRef): Promise<IUserRecord | null> {
    const row = await this.ports.db.prepare(SqlUserAndScopeStore.userStatement).bind(user.id).first<IUserRow>();
    return row ? SqlRegistryMappers.userOf(row) : null;
  }

  async setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord | null> {
    await this.ports.db.prepare('UPDATE users SET project_limit = ? WHERE id = ?').bind(limitOf(limit), user.id).run();
    return this.user(user);
  }
}
