import type { ISqlDatabase } from '../sql';
import { RESOURCE_SQL_NOW } from './reserveSql';

/** Input is verified by Root's technical-ticket MAC, never accepted as HTTP identity/current. */
export interface IPrimaryPreviewTarget {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly kind: 'pages' | 'prefabs';
  readonly lookupKey: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  readonly expiresAtMs: number;
}

/** One primary SQL snapshot fences every new private preview I/O and the returned bytes. */
export class SqlPreviewReads {
  constructor(private readonly db: ISqlDatabase) { }

  async confirm(value: IPrimaryPreviewTarget): Promise<boolean> {
    const row = await this.db.prepare(`SELECT 1 AS allowed FROM resource_ownership r JOIN projects p ON p.id=r.project_id
JOIN project_resource_catalogues c ON c.project_id=p.id
WHERE r.project_id=? AND r.resource_id=? AND r.incarnation=? AND r.access_version=? AND r.kind=? AND r.lookup_key=?
AND r.state='live' AND r.scope_id IS NOT NULL AND r.active_operation_id IS NULL AND p.status='active'
AND c.source_key=? AND c.source_generation=? AND ? > ${RESOURCE_SQL_NOW}`)
      .bind(value.projectId, value.resourceId, value.incarnation, value.accessVersion, value.kind, value.lookupKey,
        value.sourceKey, value.sourceGeneration, value.expiresAtMs).first<{ allowed: number }>();
    return row?.allowed === 1;
  }
}
