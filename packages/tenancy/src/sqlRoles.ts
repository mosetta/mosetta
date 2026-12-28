import type { IRoleDefinition } from '@mosetta/server-action/access';
import { ProjectRoleChanges } from './roleChanges';
import type { IProjectRoleState, IRoleMembership } from './roleChanges';
import type { IProjectRoleStore } from './roleRegistry';
import type { ISqlDatabase, ISqlStatement } from './sql';

interface IRoleSnapshotRow {
  project_id: string;
  revision: number;
  scope_ids: string;
  human_ids: string;
  roles: string;
  members: string;
  invitations: string;
}

/** Universal ownership through included roles, regardless of a display title or role ID. */
export const OWNED_PROJECT_IDS = `(WITH RECURSIVE held(project_id, role_id) AS (
  SELECT project_id, role_id FROM grants WHERE user_id = ?
  UNION
  SELECT h.project_id, j.value FROM held h
    JOIN project_roles r ON r.project_id = h.project_id AND r.id = h.role_id
    JOIN json_each(r.includes) j
)
SELECT DISTINCT h.project_id FROM held h
  JOIN project_roles r ON r.project_id = h.project_id AND r.id = h.role_id
  JOIN json_each(r.allowances) a
WHERE NOT EXISTS(SELECT 1 FROM project_retirements tombstone WHERE tombstone.project_id=h.project_id) AND json_extract(a.value, '$.permission') = '*' AND json_extract(a.value, '$.scopeId') = '*')`;

export const OWNED_PROJECT_COUNT = `(SELECT COUNT(*) FROM ${OWNED_PROJECT_IDS})`;

/** Normalized role storage; all reads in an authorization decision share one SQLite snapshot. */
export class SqlProjectRoleStore implements IProjectRoleStore {
  static readonly snapshotStatement = 'SELECT v.project_id, v.revision, '
    + '(SELECT json_group_array(id) FROM project_scopes WHERE project_id = v.project_id) AS scope_ids, '
    + '(SELECT json_group_array(user_id) FROM (SELECT DISTINCT user_id FROM identities WHERE subject IS NOT NULL AND '
    + '(user_id IN (SELECT user_id FROM grants WHERE project_id = v.project_id) OR user_id IN (SELECT value FROM json_each(?))))) AS human_ids, '
    + '(SELECT json_group_array(json_object(\'projectId\', project_id, \'id\', id, \'title\', title, \'allowances\', json(allowances), \'includes\', json(includes))) '
    + 'FROM (SELECT * FROM project_roles WHERE project_id = v.project_id ORDER BY id)) AS roles, '
    + '(SELECT json_group_array(json_object(\'userId\', user_id, \'roleId\', role_id)) FROM '
    + '(SELECT user_id, role_id FROM grants WHERE project_id = v.project_id ORDER BY user_id, role_id)) AS members, '
    + '(SELECT json_group_array(json_object(\'id\', id, \'roleIds\', json(role_ids))) FROM '
    + '(SELECT id, role_ids FROM project_invitations WHERE project_id = v.project_id AND state = \'pending\' '
    + 'AND expires_at_ms > (CAST(strftime(\'%s\', \'now\') AS INTEGER) * 1000 + CAST(substr(strftime(\'%f\', \'now\'), 4, 3) AS INTEGER)) ORDER BY id)) AS invitations '
    + 'FROM project_access_versions v WHERE v.project_id = ?';

  constructor(private readonly db: ISqlDatabase, private readonly newId: () => string = () => crypto.randomUUID()) {}

  static seed(
    ...args: [db: ISqlDatabase, projectId: string, ownerId: string, roles: readonly IRoleDefinition[]]
  ): ISqlStatement[] {
    const [db, projectId, ownerId, roles] = args;
    return [
      db.prepare('INSERT INTO project_access_versions (project_id, revision) SELECT id, 1 FROM projects WHERE id = ?').bind(projectId),
      db.prepare(
        'INSERT INTO project_roles (project_id, id, title, allowances, includes) '
        + 'SELECT ?, json_extract(value, \'$.id\'), json_extract(value, \'$.title\'), json_extract(value, \'$.allowances\'), json_extract(value, \'$.includes\') '
        + 'FROM json_each(?) WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?)',
      ).bind(projectId, JSON.stringify(roles), projectId),
      db.prepare('INSERT INTO grants (project_id, user_id, role_id) SELECT id, ?, \'owner\' FROM projects WHERE id = ?').bind(ownerId, projectId),
    ];
  }

  async read(projectId: string, candidates: readonly string[] = []): Promise<IProjectRoleState | null> {
    const row = await this.db.prepare(SqlProjectRoleStore.snapshotStatement).bind(JSON.stringify(candidates), projectId).first<IRoleSnapshotRow>();
    if (!row) return null;
    return {
      projectId: row.project_id, revision: row.revision, scopeIds: JSON.parse(row.scope_ids) as string[],
      humanIds: JSON.parse(row.human_ids) as string[], roles: JSON.parse(row.roles) as IRoleDefinition[], members: JSON.parse(row.members) as IRoleMembership[], invitations: JSON.parse(row.invitations) as IProjectRoleState['invitations'],
    };
  }

  async commit(projectId: string, revision: number, next: IProjectRoleState): Promise<boolean> {
    if (next.projectId !== projectId || next.revision !== revision + 1 || next.roles.some((role) => role.projectId !== projectId)) return false;
    const state = ProjectRoleChanges.copy(next);
    const nonce = this.newId();
    const guard = 'EXISTS (SELECT 1 FROM project_access_versions WHERE project_id = ? AND revision = ? AND write_nonce = ?)';
    const done = await this.db.batch([
      this.db.prepare('UPDATE project_access_versions SET revision = revision + 1, write_nonce = ? WHERE project_id = ? AND revision = ?').bind(nonce, projectId, revision),
      this.db.prepare(`DELETE FROM grants WHERE project_id = ? AND ${guard}`).bind(projectId, projectId, state.revision, nonce),
      this.db.prepare(`DELETE FROM project_roles WHERE project_id = ? AND ${guard}`).bind(projectId, projectId, state.revision, nonce),
      this.db.prepare(
        'INSERT INTO project_roles (project_id, id, title, allowances, includes) '
        + 'SELECT ?, json_extract(value, \'$.id\'), json_extract(value, \'$.title\'), json_extract(value, \'$.allowances\'), json_extract(value, \'$.includes\') '
        + `FROM json_each(?) WHERE ${guard}`,
      ).bind(projectId, JSON.stringify(state.roles), projectId, state.revision, nonce),
      this.db.prepare(
        'INSERT INTO grants (project_id, user_id, role_id) SELECT ?, json_extract(value, \'$.userId\'), json_extract(value, \'$.roleId\') '
        + `FROM json_each(?) WHERE ${guard}`,
      ).bind(projectId, JSON.stringify(state.members), projectId, state.revision, nonce),
      // Clearing the nonce prevents a failed competing CAS from matching a completed writer,
      // even when an injected test clock deliberately repeats a nonce.
      this.db.prepare('UPDATE project_access_versions SET write_nonce = NULL WHERE project_id = ? AND revision = ? AND write_nonce = ?')
        .bind(projectId, state.revision, nonce),
    ]);
    return (done[0].meta.changes ?? 0) > 0;
  }
}
