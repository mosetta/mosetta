import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IResourceMutation } from './model';
import type { IMediaTicketRecord } from './sqlMediaUploads';
import type { IMediaCompletionRecord, IMediaPublicationRecord32, IMediaSavedRecord } from './mediaResourceModel';
const assetColumns = ['project_id', 'resource_id', 'incarnation', 'completion_operation_id', 'source_key', 'source_generation', 'saved_key', 'saved_version', 'sha256', 'size', 'content_type', 'md5', 'final_key'];
const assetKeys = ['projectId', 'resourceId', 'incarnation', 'completionOperationId', 'sourceKey', 'sourceGeneration', 'savedKey', 'savedVersion', 'sha256', 'size', 'type', 'md5', 'finalKey'] as const;
/** Primary Root ledger only. A completed save is not a personal uploader ACL. */
export class SqlMediaResources {
  constructor(private readonly db: ISqlDatabase) { }

  async saved(projectId: string, resourceId: string): Promise<IMediaSavedRecord | null> {
    const row = await this.db.prepare('SELECT * FROM media_saved_resources WHERE project_id=? AND resource_id=?').bind(projectId, resourceId).first<Record<string, unknown>>();
    return row ? Object.fromEntries(assetKeys.map((key, index) => [key, row[assetColumns[index]]])) as unknown as IMediaSavedRecord : null;
  }

  async completion(ticketDigest: string): Promise<IMediaCompletionRecord | null> {
    const row = await this.db.prepare('SELECT * FROM media_resource_completions WHERE ticket_digest=?').bind(ticketDigest).first<Record<string, unknown>>();
    return row ? { ticketDigest: row.ticket_digest as string, operationId: row.operation_id as string, sourceVersion: row.source_version as string, savedKey: row.saved_key as string, sourceMd5: row.source_md5 as string | null, copyDigest: row.copy_digest as string, savedVersion: row.saved_version as string | null, requestDigest: row.saved_request_digest as string | null } : null;
  }

  async sealCompletion(ticket: IMediaTicketRecord, mutation: IResourceMutation, sourceVersion: string, savedKey: string, md5: string | null, copyDigest: string): Promise<void> {
    const result = await this.db.prepare(`INSERT INTO media_resource_completions(ticket_digest,operation_id,source_version,saved_key,source_md5,copy_digest)
SELECT t.ticket_digest,m.operation_id,?,?,?,? FROM media_upload_tickets t JOIN resource_mutations m ON m.operation_id=t.publish_operation_id
JOIN resource_ownership r ON r.project_id=t.project_id AND r.resource_id=t.resource_id JOIN resource_execution e ON e.operation_id=m.operation_id
WHERE t.ticket_digest=? AND m.operation_id=? AND m.nonce=? AND m.state='reserved' AND m.operation='save' AND e.state='owned'
AND r.state='live' AND r.kind='media' AND r.incarnation=t.incarnation AND r.scope_id=t.scope_id AND r.access_version=t.access_version AND r.active_operation_id=m.operation_id
AND NOT EXISTS(SELECT 1 FROM resource_execution_steps s WHERE s.operation_id=m.operation_id AND s.state<>'completed')`)
      .bind(sourceVersion, savedKey, md5, copyDigest, ticket.ticketDigest, mutation.operationId, mutation.nonce).run();
    if (result.meta.changes !== 1)
      throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async copiedSave(ticket: IMediaTicketRecord, mutation: IResourceMutation, version: string, requestDigest: string): Promise<void> {
    const result = await this.db.prepare(`UPDATE media_resource_completions SET saved_version=?,saved_request_digest=? WHERE ticket_digest=? AND operation_id=? AND saved_version IS NULL
AND EXISTS(SELECT 1 FROM resource_execution e JOIN resource_mutations m ON m.operation_id=e.operation_id JOIN resource_execution_steps s ON s.operation_id=e.operation_id
WHERE m.operation_id=media_resource_completions.operation_id AND m.nonce=? AND m.state='reserved' AND e.state='owned' AND s.step_id='media-save-copy' AND s.state='completed' AND s.request_digest=?)`)
      .bind(version, requestDigest, ticket.ticketDigest, mutation.operationId, mutation.nonce, requestDigest).run();
    if (result.meta.changes !== 1)
      throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async materializeSave(ticket: IMediaTicketRecord): Promise<IMediaSavedRecord> {
    await this.db.prepare(`INSERT INTO media_saved_resources(${assetColumns.join(',')})
SELECT t.project_id,t.resource_id,t.incarnation,m.operation_id,t.source_key,t.source_generation,c.saved_key,c.saved_version,t.expected_sha256,t.size,t.content_type,c.source_md5,t.final_key
FROM media_upload_tickets t JOIN media_resource_completions c ON c.ticket_digest=t.ticket_digest JOIN resource_mutations m ON m.operation_id=c.operation_id
JOIN resource_execution e ON e.operation_id=m.operation_id JOIN resource_execution_steps s ON s.operation_id=m.operation_id
WHERE t.ticket_digest=? AND m.state='completed' AND e.state='finished' AND s.step_id='media-save-copy' AND s.state='completed' AND s.request_digest=c.saved_request_digest
AND c.saved_version IS NOT NULL ON CONFLICT(project_id,resource_id) DO NOTHING`).bind(ticket.ticketDigest).run();
    const asset = await this.saved(ticket.projectId, ticket.resourceId);
    if (!asset || asset.incarnation !== ticket.incarnation || asset.completionOperationId !== ticket.publishOperationId)
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    return asset;
  }

  async publication(projectId: string, resourceId: string): Promise<IMediaPublicationRecord32 | null> {
    const row = await this.db.prepare('SELECT * FROM media_resource_publications WHERE project_id=? AND resource_id=?').bind(projectId, resourceId).first<Record<string, unknown>>();
    return row ? { projectId: row.project_id as string, resourceId: row.resource_id as string, incarnation: row.incarnation as string, operationId: row.operation_id as string, copyDigest: row.copy_digest as string, publicUrl: row.public_url as string, publicVersion: row.public_version as string | null, requestDigest: row.request_digest as string | null, state: row.state as 'sealed' | 'published' } : null;
  }

  async sealPublication(asset: IMediaSavedRecord, mutation: IResourceMutation, copyDigest: string, publicUrl: string): Promise<void> {
    const result = await this.db.prepare(`INSERT INTO media_resource_publications(project_id,resource_id,incarnation,operation_id,copy_digest,public_url,state)
SELECT a.project_id,a.resource_id,a.incarnation,m.operation_id,?,?,'sealed' FROM media_saved_resources a JOIN resource_ownership r ON r.project_id=a.project_id AND r.resource_id=a.resource_id
JOIN resource_mutations m ON m.operation_id=r.active_operation_id JOIN resource_execution e ON e.operation_id=m.operation_id
WHERE a.project_id=? AND a.resource_id=? AND a.incarnation=? AND m.operation_id=? AND m.nonce=? AND m.state='reserved' AND m.operation='publish' AND e.state='owned'
AND r.state='live' AND r.kind='media' AND r.incarnation=a.incarnation AND r.access_version=m.access_version
AND NOT EXISTS(SELECT 1 FROM resource_execution_steps s WHERE s.operation_id=m.operation_id AND s.state<>'completed')`)
      .bind(copyDigest, publicUrl, asset.projectId, asset.resourceId, asset.incarnation, mutation.operationId, mutation.nonce).run();
    if (result.meta.changes !== 1)
      throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async copiedPublication(asset: IMediaSavedRecord, mutation: IResourceMutation, version: string, requestDigest: string): Promise<void> {
    const result = await this.db.prepare(`UPDATE media_resource_publications SET public_version=?,request_digest=? WHERE project_id=? AND resource_id=? AND operation_id=? AND public_version IS NULL
AND EXISTS(SELECT 1 FROM resource_execution e JOIN resource_mutations m ON m.operation_id=e.operation_id JOIN resource_execution_steps s ON s.operation_id=e.operation_id
WHERE m.operation_id=media_resource_publications.operation_id AND m.nonce=? AND m.state='reserved' AND e.state='owned' AND s.step_id='media-publish-copy' AND s.state='completed' AND s.request_digest=?)`)
      .bind(version, requestDigest, asset.projectId, asset.resourceId, mutation.operationId, mutation.nonce, requestDigest).run();
    if (result.meta.changes !== 1)
      throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async materializePublication(asset: IMediaSavedRecord): Promise<IMediaPublicationRecord32> {
    await this.db.prepare(`UPDATE media_resource_publications SET state='published' WHERE project_id=? AND resource_id=? AND state='sealed' AND public_version IS NOT NULL
AND EXISTS(SELECT 1 FROM resource_mutations m JOIN resource_execution e ON e.operation_id=m.operation_id JOIN resource_execution_steps s ON s.operation_id=m.operation_id
WHERE m.operation_id=media_resource_publications.operation_id AND m.state='completed' AND e.state='finished' AND s.step_id='media-publish-copy' AND s.state='completed' AND s.request_digest=media_resource_publications.request_digest)`)
      .bind(asset.projectId, asset.resourceId).run();
    const result = await this.publication(asset.projectId, asset.resourceId);
    if (!result || result.state !== 'published' || result.incarnation !== asset.incarnation)
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    return result;
  }
}
