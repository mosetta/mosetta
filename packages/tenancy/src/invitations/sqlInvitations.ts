import { IdentityError, IdentitySecrets } from '@mosetta/identity';
import { ProjectAllowances } from '@mosetta/identity/authorization';
import type { IProjectAllowance } from '@mosetta/identity/authorization';
import type { ISqlDatabase } from '../sql';
import { ProjectRoleChanges } from '../roleChanges';
import { SqlProjectRoleStore } from '../sqlRoles';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_CURRENT_GUARD, RESOURCE_FAMILY_GUARD, RESOURCE_SQL_NOW } from '../resources/reserveSql';
import type { InvitationAuthority } from './authority';
import type { IInvitationAccept, IInvitationAuthorityCheck, IInvitationChallenge, IInvitationList, IInvitationShown, IInvitationView } from './model';

interface IRow {
  id: string; project_id: string; secret_hash: string; issuer_id: string; issuer_session_id: string; issuer_grant_id: string | null;
  role_ids: string; ceiling: string; origin_json: string; created_at_ms: number; expires_at_ms: number;
  state: 'pending' | 'accepted' | 'revoked'; accepted_by: string | null;
}
const HUMAN = (id: string) => `EXISTS (SELECT 1 FROM identities human WHERE human.user_id = ${id} AND human.subject IS NOT NULL)`;
const FROM = `FROM input i, clock t JOIN projects p ON p.id = json_extract(i.intent, '$.projectId')
JOIN project_access_versions v ON v.project_id = p.id JOIN project_resource_catalogues c ON c.project_id = p.id
JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')`;
const FRESH = ` AND p.ready = 1 ${RESOURCE_CURRENT_GUARD}${RESOURCE_FAMILY_GUARD} AND ${HUMAN('json_extract(i.authority, \'$.proof.personId\')')}`;
/** Durable issuance is independent of natural expiry, but explicit family/ancestry revocation is permanent. */
const ORIGIN = `EXISTS (SELECT 1 FROM identity_sessions os WHERE os.id = invite.issuer_session_id AND os.person_id = invite.issuer_id
 AND os.revoked_at IS NULL AND os.kind = json_extract(invite.origin_json, '$.origin.session.kind')
 AND os.created_at = json_extract(invite.origin_json, '$.origin.session.createdAt')
 AND os.grant_id IS json_extract(invite.origin_json, '$.origin.session.grantId'))
 AND ${HUMAN('invite.issuer_id')}
 AND NOT EXISTS (SELECT 1 FROM json_each(invite.origin_json, '$.origin.grants') old LEFT JOIN identity_grants g ON g.id = json_extract(old.value, '$.id')
 WHERE g.id IS NULL OR g.revoked_at IS NOT NULL OR g.person_id <> invite.issuer_id OR g.session_id <> invite.issuer_session_id
 OR g.kind <> json_extract(old.value, '$.kind') OR g.audience <> json_extract(old.value, '$.audience')
 OR g.issued_at <> json_extract(old.value, '$.issuedAt') OR g.ceiling <> json_extract(old.value, '$.ceiling')
 OR g.parent_id IS NOT json_extract(old.value, '$.parentId') OR g.parent_token_id IS NOT json_extract(old.value, '$.parentTokenId'))`;

interface IInvitationPolicyCheck {
  readonly projectId: string;
  readonly check: IInvitationAuthorityCheck;
  readonly people: readonly string[];
  readonly issuerId: string;
  readonly ceiling: readonly IProjectAllowance[];
  readonly roleIds: readonly string[];
}

interface IInvitationStateChange {
  readonly row: IRow;
  readonly check: IInvitationAuthorityCheck;
  readonly state: 'accepted' | 'revoked';
  readonly receiverId: string | null;
}

export class SqlProjectInvitations {
  private readonly db: ISqlDatabase;

  private readonly authority: InvitationAuthority;

  private readonly ttlMs: number;

  private readonly now: () => number;

  constructor(
    ...args: [db: ISqlDatabase, authority: InvitationAuthority, ttlMs?: number, now?: () => number]
  ) {
    const [db, authority, ttlMs = 7 * 24 * 60 * 60 * 1000, now = Date.now] = args;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new IdentityError('INVALID_CONFIG');
    this.db = db;
    this.authority = authority;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  private async authorized(projectId: string, action: string, input: unknown): Promise<IInvitationAuthorityCheck> {
    if (!ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_REQUEST');
    const challenge: IInvitationChallenge = { projectId, action, input: JSON.stringify(input) };
    return this.authority.consume(await this.authority.prepare(challenge), challenge);
  }

  private async policy(input: IInvitationPolicyCheck): Promise<void> {
    const state = await new SqlProjectRoleStore(this.db).read(input.projectId, input.people);
    if (!state || state.revision !== input.check.check.accessRevision) throw new IdentityError('INVALID_REQUEST');
    if (!new ProjectRoleChanges(state, input.check.operations).canAssign({ userId: input.issuerId, ceiling: input.ceiling }, input.roleIds)) {
      throw new IdentityError('FORBIDDEN');
    }
  }

  private static shown(row: IRow, now: number): IInvitationShown {
    return { id: row.id, roleIds: JSON.parse(row.role_ids) as string[], issuerId: row.issuer_id,
      state: row.state === 'pending' && row.expires_at_ms <= now ? 'expired' : row.state,
      createdAtMs: row.created_at_ms, expiresAtMs: row.expires_at_ms };
  }

  async list(projectId: string): Promise<IInvitationList> {
    const check = await this.authorized(projectId, 'list', null);
    // A role assigner may inspect safe history even after the original offered role was removed.
    const state = await new SqlProjectRoleStore(this.db).read(projectId, [check.check.proof.personId]);
    if (!state || state.revision !== check.check.accessRevision || !state.roles.some((role) => new ProjectRoleChanges(state, check.operations).canAssign({ userId: check.check.proof.personId, ceiling: check.ceiling }, [role.id]))) throw new IdentityError('FORBIDDEN');
    const row = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}SELECT
(SELECT json_group_array(json_object('id', id, 'project_id', project_id, 'issuer_id', issuer_id, 'role_ids', role_ids,
 'state', state, 'created_at_ms', created_at_ms, 'expires_at_ms', expires_at_ms))
 FROM (SELECT * FROM project_invitations WHERE project_id = p.id ORDER BY created_at_ms DESC, id)) AS invitations ${FROM}
WHERE 1 = 1 ${FRESH}`)
      .bind(JSON.stringify(check.check), JSON.stringify({ projectId }), '', '').first<{ invitations: string }>();
    if (!row) throw new IdentityError('FORBIDDEN');
    return { projectId, revision: check.check.accessRevision, invitations: (JSON.parse(row.invitations) as IRow[]).map((one) => SqlProjectInvitations.shown(one, this.now())) };
  }

  async create(projectId: string, revision: number, roleIds: readonly string[]): Promise<{ id: string; secret: string; expiresAtMs: number }> {
    if (!Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(roleIds) || roleIds.length > 50 || !roleIds.every(ProjectAllowances.isId)) throw new IdentityError('INVALID_REQUEST');
    const check = await this.authorized(projectId, 'create', { revision, roleIds });
    if (revision !== check.check.accessRevision) throw new IdentityError('INVALID_REQUEST');
    const issuerId = check.check.proof.personId;
    await this.policy({ projectId, check, people: [issuerId], issuerId, ceiling: check.ceiling, roleIds });
    const id = crypto.randomUUID(); const secret = IdentitySecrets.random(); const hash = await IdentitySecrets.hash(secret);
    const origin = JSON.stringify({ origin: check.origin, provenance: check.check });
    const nonce = crypto.randomUUID();
    try {
      const result = await this.db.batch([
        this.db.prepare(`${RESOURCE_AUTHORITY_CTE}UPDATE project_access_versions SET revision = revision + 1, write_nonce = ?
WHERE project_id IN (SELECT p.id ${FROM} WHERE 1 = 1 ${FRESH})`)
          .bind(JSON.stringify(check.check), JSON.stringify({ projectId }), '', '', nonce),
        this.db.prepare(`INSERT INTO project_invitations
(id, project_id, secret_hash, issuer_id, issuer_session_id, issuer_grant_id, role_ids, ceiling, origin_json, created_at_ms, expires_at_ms, state)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ${RESOURCE_SQL_NOW}, ${RESOURCE_SQL_NOW} + ?, 'pending'
WHERE EXISTS (SELECT 1 FROM project_access_versions WHERE project_id = ? AND write_nonce = ?)`)
          .bind(id, projectId, hash, issuerId, check.check.proof.sessionId, check.check.proof.grantId ?? null,
            JSON.stringify(roleIds), JSON.stringify(check.ceiling), origin, this.ttlMs, projectId, nonce),
        this.db.prepare('UPDATE project_access_versions SET write_nonce = NULL WHERE project_id = ? AND write_nonce = ?').bind(projectId, nonce),
      ]);
      if (result[1].meta.changes !== 1) throw new IdentityError('FORBIDDEN');
      const row = await this.db.prepare('SELECT expires_at_ms FROM project_invitations WHERE id = ?').bind(id).first<{ expires_at_ms: number }>();
      if (!row) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { id, secret, expiresAtMs: row.expires_at_ms };
    } catch (error) {
      if (error instanceof IdentityError) throw error; throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private async find(secret: string): Promise<IRow> {
    if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(secret)) throw new IdentityError('INVALID_REQUEST');
    const row = await this.db.prepare('SELECT * FROM project_invitations WHERE secret_hash = ?').bind(await IdentitySecrets.hash(secret)).first<IRow>();
    if (!row) throw new IdentityError('FORBIDDEN'); return row;
  }

  async view(secret: string): Promise<IInvitationView> {
    const row = await this.find(secret);
    const check = await this.authorized(row.project_id, 'view', { id: row.id });
    if (check.check.proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    const state = await new SqlProjectRoleStore(this.db).read(row.project_id, [row.issuer_id, check.check.proof.personId]);
    if (!state || state.revision !== check.check.accessRevision) throw new IdentityError('INVALID_REQUEST');
    const project = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}SELECT p.subdomain ${FROM} WHERE 1 = 1 ${FRESH}`)
      .bind(JSON.stringify(check.check), JSON.stringify({ projectId: row.project_id }), '', '').first<{ subdomain: string }>();
    if (!project) throw new IdentityError('FORBIDDEN');
    const ids = JSON.parse(row.role_ids) as string[];
    return { id: row.id, projectId: row.project_id, projectTitle: project.subdomain, revision: state.revision,
      receiverId: check.check.proof.personId, roles: ids.map((id) => ({ id, title: state.roles.find((one) => one.id === id)?.title ?? id })),
      state: SqlProjectInvitations.shown(row, this.now()).state };
  }

  async revoke(projectId: string, revision: number, id: string): Promise<void> {
    const row = await this.db.prepare('SELECT * FROM project_invitations WHERE project_id = ? AND id = ?').bind(projectId, id).first<IRow>();
    if (!row) throw new IdentityError('FORBIDDEN');
    const check = await this.authorized(projectId, 'revoke', { revision, id });
    if (check.check.accessRevision !== revision) throw new IdentityError('INVALID_REQUEST');
    await this.policy({
      projectId,
      check,
      people: [check.check.proof.personId],
      issuerId: check.check.proof.personId,
      ceiling: check.ceiling,
      roleIds: JSON.parse(row.role_ids) as string[],
    });
    await this.change({ row, check, state: 'revoked', receiverId: null });
  }

  async accept(secret: string, input: IInvitationAccept): Promise<{ readonly accepted: true; readonly repeated: boolean }> {
    const row = await this.find(secret);
    const check = await this.authorized(row.project_id, 'accept', input);
    if (check.check.proof.kind !== 'session' || input.receiverId !== check.check.proof.personId || input.id !== row.id) throw new IdentityError('FORBIDDEN');
    // Terminal visits acknowledge the receipt; they never restore a subsequently removed assignment.
    if (row.state === 'accepted') {
      if (row.accepted_by !== input.receiverId) throw new IdentityError('FORBIDDEN');
      return { accepted: true, repeated: true };
    }
    if (row.state !== 'pending' || row.expires_at_ms <= this.now() || input.revision !== check.check.accessRevision) throw new IdentityError('INVALID_REQUEST');
    await this.policy({
      projectId: row.project_id,
      check,
      people: [row.issuer_id, input.receiverId],
      issuerId: row.issuer_id,
      ceiling: JSON.parse(row.ceiling) as IProjectAllowance[],
      roleIds: JSON.parse(row.role_ids) as string[],
    });
    await this.change({ row, check, state: 'accepted', receiverId: input.receiverId });
    return { accepted: true, repeated: false };
  }

  private async change(input: IInvitationStateChange): Promise<void> {
    const { row, check, state, receiverId } = input;
    const nonce = crypto.randomUUID();
    try {
      const done = await this.db.batch([
        this.db.prepare(`${RESOURCE_AUTHORITY_CTE}UPDATE project_access_versions SET revision = revision + 1, write_nonce = ?
WHERE project_id IN (SELECT p.id ${FROM} JOIN project_invitations invite ON invite.project_id = p.id
WHERE invite.id = ? AND invite.state = 'pending' AND invite.expires_at_ms > t.now_ms ${FRESH}
 AND (? <> 'accepted' OR (json_extract(i.authority, '$.proof.kind') = 'session' AND ${ORIGIN})))`)
          .bind(JSON.stringify(check.check), JSON.stringify({ projectId: row.project_id }), '', '', nonce, row.id, state),
        this.db.prepare(`UPDATE project_invitations SET state = ?, accepted_by = ?, changed_by = ?, changed_at_ms = ${RESOURCE_SQL_NOW}, write_nonce = ?
WHERE id = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM project_access_versions WHERE project_id = ? AND write_nonce = ?)`)
          .bind(state, receiverId, check.check.proof.personId, nonce, row.id, row.project_id, nonce),
        this.db.prepare(`INSERT INTO grants (project_id, user_id, role_id)
SELECT invite.project_id, invite.accepted_by, roles.value FROM project_invitations invite, json_each(invite.role_ids) roles
WHERE invite.id = ? AND invite.state = 'accepted' AND invite.write_nonce = ?
ON CONFLICT (project_id, user_id, role_id) DO NOTHING`).bind(row.id, nonce),
        this.db.prepare('UPDATE project_invitations SET write_nonce = NULL WHERE id = ? AND write_nonce = ?').bind(row.id, nonce),
        this.db.prepare('UPDATE project_access_versions SET write_nonce = NULL WHERE project_id = ? AND write_nonce = ?').bind(row.project_id, nonce),
      ]);
      if (done[1].meta.changes !== 1) throw new IdentityError('INVALID_REQUEST');
    } catch (error) {
      if (error instanceof IdentityError) throw error; throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
