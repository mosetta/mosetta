import { mediaReferences } from '@mosetta/content/media';
import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '@mosetta/tenancy';

const PUBLISHED_MEDIA_SQL = `SELECT 1 AS allowed FROM media_saved_resources s
JOIN media_resource_publications p ON p.project_id=s.project_id AND p.resource_id=s.resource_id
JOIN resource_ownership r ON r.project_id=s.project_id AND r.resource_id=s.resource_id
JOIN projects project ON project.id=s.project_id
WHERE s.project_id=? AND s.resource_id=? AND s.incarnation=?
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
    for (const asset of references) {
      const row = await this.#database
        .prepare(PUBLISHED_MEDIA_SQL)
        .bind(projectId, asset.resourceId, asset.incarnation)
        .first<{ readonly allowed: number }>();
      if (row?.allowed !== 1) {
        throw new IdentityError('FORBIDDEN');
      }
    }
  }
}

/** @deprecated Use `new MediaPublicationGuard(database).assertPublished(...)` instead. */
export function assertPublishedMedia(
  database: ISqlDatabase,
  projectId: string,
  document: unknown,
): Promise<void> {
  return new MediaPublicationGuard(database).assertPublished(projectId, document);
}
