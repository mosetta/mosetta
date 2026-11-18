import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from './sql';
import { REGISTRY_MIGRATIONS } from './migrations';
import type { IResourceAuthorityCheck } from './resources/model';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_CURRENT_GUARD, RESOURCE_FAMILY_GUARD } from './resources/reserveSql';

export const PROJECT_DELETION_SCHEMA_SQL = `SELECT json_group_array(json_object('type', type, 'name', name, 'table', tbl_name, 'sql', sql)) AS schema_json
FROM (SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name)`;

/** Internal Root lifecycle admission, never an application SQL or caller-supplied proof port. */
export interface IProjectDeletion {
  begin(projectId: string): Promise<boolean>;
}

/** The constructor is trusted: authorize closes over the actual selected original credential. */
export class SqlProjectDeletion implements IProjectDeletion {
  constructor(private readonly db: ISqlDatabase, private readonly authorize: (projectId: string) => Promise<IResourceAuthorityCheck>,
    private readonly trustedSchema: string | null = null) {}

  async begin(projectId: string): Promise<boolean> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    if (!this.trustedSchema) return false;
    // New retained bootstrap receipts are not a project purge authorization.
    const retained = await this.db.prepare('SELECT 1 AS retained FROM project_creations WHERE project_id = ? OR template_project_id = ? LIMIT 1')
      .bind(projectId, projectId).first<{ retained: number }>();
    if (retained || await this.db.prepare('SELECT 1 AS retained FROM project_media_storage_bindings WHERE project_id=?').bind(projectId).first()) return false;
    const check = await this.authorize(projectId);
    try {
      const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}UPDATE projects AS p SET status = 'deleting'
FROM input i, clock t
JOIN project_access_versions v ON v.project_id = json_extract(i.intent, '$.projectId')
JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
JOIN project_resource_catalogues c ON c.project_id = v.project_id
WHERE p.id = v.project_id
${RESOURCE_CURRENT_GUARD}${RESOURCE_FAMILY_GUARD}
 AND NOT EXISTS (SELECT 1 FROM project_media_storage_bindings media WHERE media.project_id=p.id)
 AND NOT EXISTS (SELECT 1 FROM project_creations creation WHERE creation.project_id = p.id OR creation.template_project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM project_io_operations io WHERE io.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM project_io_palette_ensures io WHERE io.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM project_io_catalogue_projects io WHERE io.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM project_resources a WHERE a.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM project_journal a WHERE a.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM project_invitations invitation WHERE invitation.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM resource_ownership r WHERE r.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM resource_mutations m WHERE m.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM media_upload_tickets m WHERE m.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM media_upload_publications m JOIN media_upload_tickets t ON t.ticket_digest = m.ticket_digest WHERE t.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM media_saved_resources m WHERE m.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM media_resource_publications m WHERE m.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM media_preview_leases m WHERE m.project_id = p.id)
 AND NOT EXISTS (SELECT 1 FROM media_resource_completions m JOIN media_upload_tickets t ON t.ticket_digest = m.ticket_digest WHERE t.project_id = p.id)
 AND (${PROJECT_DELETION_SCHEMA_SQL}) = ?
 AND (SELECT json_group_array(name) FROM (SELECT name FROM _mosetta_migrations ORDER BY name)) = ?`)
        .bind(JSON.stringify(check), JSON.stringify({ projectId }), crypto.randomUUID(), JSON.stringify(check.proof), this.trustedSchema,
          JSON.stringify(REGISTRY_MIGRATIONS.map((step) => step.name).sort())).run();
      return result.meta.changes === 1;
    } catch {
      // Missing schema, an unknown commit reply, or SQL failure never starts external deletion.
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
