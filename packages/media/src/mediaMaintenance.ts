import { SqlMediaResources, SqlMediaStorageBindings, SqlProjectResourceCatalogues } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { logTelemetry, safeErrorOf } from '@mosetta/host-platform/platform';
import { resumeMediaPublication } from './mediaPublicCopy';
import type { IPortableMediaRuntime } from './mediaRuntime';
import type { IMediaStorageBinding, TExpiredMediaUpload } from './storageModel';

const WINDOW = 8;
export type TMediaMaintenanceConfig = Pick<IPortableMediaRuntime, 'database' | 'backend' | 'providers'>;

/** Repeated physical deletes and immutable public copies are safe across crashes and concurrent hosts. */
export async function maintainProjectMedia(db: ISqlDatabase, storage: IMediaStorageBinding, options: { now?: number; allowPublication?: boolean } = {}): Promise<void> {
  const { now = Date.now(), allowPublication = true } = options;
  const project = storage.projectId;
  const assets = new SqlMediaResources(db);
  const afterFailure = async (id: string, error: unknown) => {
    logTelemetry('error', 'media.maintenance.error', { projectId: project, error: safeErrorOf(error) });
    await db.prepare(`INSERT INTO media_maintenance_retries(project_id, work_id, retry_at_ms) VALUES(?,?,?)
      ON CONFLICT(project_id,work_id) DO UPDATE SET retry_at_ms=excluded.retry_at_ms`).bind(project, id, now + 300_000).run();
  };
  const clearRetry = (id: string) => db.prepare('DELETE FROM media_maintenance_retries WHERE project_id=? AND work_id=?').bind(project, id);
  const { results: tickets } = await db.prepare(`SELECT t.project_id AS projectId, t.ticket_digest AS id, t.resource_id AS resourceId,
    t.incarnation, t.expected_sha256 AS sha256, t.staging_key AS stagingKey, s.resource_id IS NULL AS unclaimed
    FROM media_upload_tickets t LEFT JOIN media_saved_resources s ON s.project_id=t.project_id AND s.resource_id=t.resource_id
    LEFT JOIN media_maintenance_retries x ON x.project_id=t.project_id AND x.work_id=t.ticket_digest
    WHERE t.project_id=? AND t.expires_at_ms<=? AND COALESCE(x.retry_at_ms,0)<=? ORDER BY t.expires_at_ms LIMIT ?`)
    .bind(project, now, now, WINDOW).all<TExpiredMediaUpload & { id: string; unclaimed: number }>();
  for (const ticket of tickets) {
    try {
      await storage.discardExpired(ticket, ticket.unclaimed === 1);
      await db.batch([
        db.prepare('DELETE FROM media_upload_tickets WHERE project_id=? AND ticket_digest=? AND expires_at_ms<=?').bind(project, ticket.id, now),
        db.prepare(`DELETE FROM resource_ownership WHERE project_id=? AND resource_id=? AND incarnation=? AND kind='media'
          AND NOT EXISTS (SELECT 1 FROM media_saved_resources WHERE project_id=? AND resource_id=?)
          AND NOT EXISTS (SELECT 1 FROM media_upload_tickets WHERE project_id=? AND resource_id=?)`)
          .bind(project, ticket.resourceId, ticket.incarnation, project, ticket.resourceId, project, ticket.resourceId),
        clearRetry(ticket.id),
      ]);
    } catch (error) {
      // safe: keep the durable work item for another scheduled attempt.
      await afterFailure(ticket.id, error);
    }
  }
  await db.prepare('DELETE FROM media_preview_leases WHERE project_id=? AND expires_at_ms<=?')
    .bind(project, now).run();
  if (!allowPublication) return;
  const { results: plans } = await db.prepare(`SELECT p.resource_id, p.operation_id FROM media_resource_publications p
    LEFT JOIN media_maintenance_retries x ON x.project_id=p.project_id AND x.work_id=p.operation_id
    WHERE p.project_id=? AND p.state='sealed' AND COALESCE(x.retry_at_ms,0)<=? LIMIT ?`)
    .bind(project, now, WINDOW).all<{ resource_id: string; operation_id: string }>();
  for (const row of plans) {
    try {
      const plan = await assets.publication(project, row.resource_id);
      if (plan?.state === 'sealed') await resumeMediaPublication(storage, assets, plan);
      await clearRetry(row.operation_id).run();
    } catch (error) {
      // safe: keep the durable work item for another scheduled attempt.
      await afterFailure(row.operation_id, error);
    }
  }
}

export async function maintainDueMedia(config: TMediaMaintenanceConfig): Promise<void> {
  const db = config.database;
  const now = Date.now();
  const { results } = await db.prepare(`SELECT q.project_id FROM (
    SELECT project_id FROM media_upload_tickets WHERE expires_at_ms<=?
    UNION SELECT project_id FROM media_resource_publications WHERE state='sealed'
    ) q LEFT JOIN media_maintenance_runs r ON r.project_id=q.project_id
    WHERE COALESCE(r.next_at_ms,0)<=? ORDER BY COALESCE(r.next_at_ms,0), q.project_id LIMIT ?`)
    .bind(now, now, WINDOW).all<{ project_id: string }>();
  for (const { project_id: id } of results) {
    const lease = await db.prepare(`INSERT INTO media_maintenance_runs(project_id,next_at_ms) VALUES(?,?)
      ON CONFLICT(project_id) DO UPDATE SET next_at_ms=excluded.next_at_ms WHERE next_at_ms<=?`)
      .bind(id, now + 60_000, now).run();
    if (!lease.meta.changes) continue;
    try {
      const source = await new SqlProjectResourceCatalogues(db).source(id);
      const binding = await new SqlMediaStorageBindings(db).byProject(id);
      if (!binding) continue;
      const { storage } = await config.backend.open(source, config.providers(source.project), binding);
      await maintainProjectMedia(db, storage, { now, allowPublication: source.project.status === 'active' && source.project.ready === true });
    } catch (error) {
      // safe: keep the durable work item for another scheduled attempt.
      logTelemetry('error', 'media.maintenance.project', { projectId: id, error: safeErrorOf(error) });
    }
  }
}

export function scheduleMediaMaintenance(runtime: () => TMediaMaintenanceConfig): () => void {
  let maintaining = false;
  const timer = setInterval(() => {
    if (maintaining) return;
    maintaining = true;
    void Promise.resolve().then(() => maintainDueMedia(runtime()))
      .catch((error: unknown) => logTelemetry('error', 'media.maintenance.tick', { error: safeErrorOf(error) }))
      .finally(() => {
        maintaining = false;
      });
  }, 120_000);
  return () => clearInterval(timer);
}
