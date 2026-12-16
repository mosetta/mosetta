import { mediaReferences } from '@mosetta/content/media';
import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '@mosetta/tenancy';

const PUBLISHED_MEDIA_SQL = `SELECT count(*) AS allowed FROM json_each(?) j
JOIN media_saved_resources s ON s.resource_id=json_extract(j.value,'$.resourceId')
AND s.incarnation=json_extract(j.value,'$.incarnation')
JOIN media_resource_publications p ON p.project_id=s.project_id AND p.resource_id=s.resource_id
JOIN resource_ownership r ON r.project_id=s.project_id AND r.resource_id=s.resource_id
JOIN projects project ON project.id=s.project_id
WHERE s.project_id=?
AND p.incarnation=s.incarnation AND p.state='published'
AND r.incarnation=s.incarnation AND r.kind='media' AND r.state='live'
AND r.scope_id IS NOT NULL AND project.status='active'`;

/** Nonmutating Root guard verifying all media referenced by a document are published. */
export class MediaPublicationGuard {
  readonly #database: ISqlDatabase;

  constructor(database: ISqlDatabase) {
    this.#database = database;
  }

  async assertPublished(projectId: string, document: unknown): Promise<void> {
    let references: ReturnType<typeof mediaReferences>;
    try {
      references = mediaReferences(document);
    } catch {
      throw new IdentityError('INVALID_REQUEST');
    }
    if (!references.length) return;
    const row = await this.#database.prepare(PUBLISHED_MEDIA_SQL)
      .bind(JSON.stringify(references), projectId).first<{ readonly allowed: number }>();
    if (row?.allowed !== references.length) throw new IdentityError('FORBIDDEN');
  }
}
