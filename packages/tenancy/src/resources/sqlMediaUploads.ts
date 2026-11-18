import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IIdentityContinuation } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IResourceMutation } from './model';

export interface IMediaTicketRecord {
  readonly ticketDigest: string;
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly scopeId: string;
  readonly accessVersion: number;
  readonly ownerPersonId: string;
  readonly ownerProofDigest: string;
  readonly continuation: IIdentityContinuation;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  readonly commandDigest: string;
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
  readonly stagingKey: string;
  readonly finalKey: string;
  readonly issueOperationId: string;
  readonly publishOperationId: string;
  readonly expiresAtMs: number;
}
export interface IMediaPublicationRecord {
  readonly sourceVersion: string;
  readonly copyDigest: string;
  readonly state: 'sealed' | 'published';
}

const columns = ['ticket_digest', 'project_id', 'resource_id', 'incarnation', 'scope_id', 'access_version', 'owner_person_id', 'owner_proof_digest',
  'continuation_json', 'source_key', 'source_generation', 'command_digest', 'expected_sha256', 'size', 'content_type', 'staging_key', 'final_key', 'issue_operation_id', 'publish_operation_id', 'expires_at_ms'];
const keys = ['ticketDigest', 'projectId', 'resourceId', 'incarnation', 'scopeId', 'accessVersion', 'ownerPersonId', 'ownerProofDigest',
  'continuation', 'sourceKey', 'sourceGeneration', 'commandDigest', 'sha256', 'size', 'type', 'stagingKey', 'finalKey', 'issueOperationId', 'publishOperationId', 'expiresAtMs'] as const;

/** Internal primary SQL only. This class/ledger is never exposed to application modules. */
export class SqlMediaUploads {
  constructor(private readonly db: ISqlDatabase) {}

  async read(ticketDigest: string): Promise<IMediaTicketRecord | null> {
    const row = await this.db.prepare('SELECT * FROM media_upload_tickets WHERE ticket_digest = ?').bind(ticketDigest).first<Record<string, unknown>>();
    return row ? Object.fromEntries(keys.map((key, index) => [key, key === 'continuation' ? JSON.parse(row[columns[index]] as string) as IIdentityContinuation : row[columns[index]]])) as unknown as IMediaTicketRecord : null;
  }

  async create(ticket: IMediaTicketRecord, mutation: IResourceMutation): Promise<void> {
    if (ticket.issueOperationId !== mutation.operationId || ticket.projectId !== mutation.intent.projectId || ticket.resourceId !== mutation.intent.resourceId
      || ticket.incarnation !== mutation.intent.incarnation || ticket.accessVersion !== mutation.intent.accessVersion
      || ticket.ownerPersonId !== mutation.authority.proof.personId
      || ticket.ownerProofDigest !== await ProjectCataloguePolicy.hash(JSON.stringify(mutation.authority.proof))) throw new IdentityError('INVALID_PASS');
    const result = await this.db.prepare(`INSERT INTO media_upload_tickets (${columns.join(',')}) SELECT ${columns.map(() => '?').join(',')}
WHERE EXISTS (SELECT 1 FROM resource_mutations m JOIN resource_ownership r ON r.project_id=m.project_id AND r.resource_id=m.resource_id
 JOIN resource_execution e ON e.operation_id=m.operation_id JOIN resource_execution_steps s ON s.operation_id=e.operation_id
 WHERE m.operation_id=? AND m.nonce=? AND m.state='reserved' AND m.operation='save' AND m.payload_digest=?
 AND r.active_operation_id=m.operation_id AND r.kind='media' AND r.lookup_key=? AND r.incarnation=? AND r.scope_id=? AND r.access_version=?
 AND json_extract(m.authority_json,'$.catalogue.sourceKey')=? AND json_extract(m.authority_json,'$.catalogue.sourceGeneration')=?
 AND e.state='owned' AND s.step_id='media-ticket' AND s.state='claimed' AND s.request_digest=?)`)
      .bind(...keys.map((key) => key === 'continuation' ? JSON.stringify(ticket[key]) : ticket[key]), mutation.operationId, mutation.nonce, ticket.commandDigest,
        ticket.finalKey, ticket.incarnation, ticket.scopeId, ticket.accessVersion, ticket.sourceKey, ticket.sourceGeneration, ticket.commandDigest).run();
    if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async publication(ticketDigest: string): Promise<IMediaPublicationRecord | null> {
    const row = await this.db.prepare('SELECT source_version,copy_digest,state FROM media_upload_publications WHERE ticket_digest=?')
      .bind(ticketDigest).first<{ source_version: string; copy_digest: string; state: IMediaPublicationRecord['state'] }>();
    return row ? { sourceVersion: row.source_version, copyDigest: row.copy_digest, state: row.state } : null;
  }

  async seal(ticket: IMediaTicketRecord, mutation: IResourceMutation, sourceVersion: string, copyDigest: string, verifyDigest: string): Promise<void> {
    const result = await this.db.prepare(`INSERT INTO media_upload_publications (ticket_digest,operation_id,source_version,copy_digest,state)
SELECT t.ticket_digest,m.operation_id,?,?,'sealed' FROM media_upload_tickets t
 JOIN resource_mutations m ON m.operation_id=t.publish_operation_id
 JOIN resource_ownership r ON r.project_id=t.project_id AND r.resource_id=t.resource_id
 JOIN resource_execution e ON e.operation_id=m.operation_id JOIN resource_execution_steps s ON s.operation_id=e.operation_id
WHERE t.ticket_digest=? AND m.operation_id=? AND m.nonce=? AND m.state='reserved' AND m.operation='publish'
 AND r.active_operation_id=m.operation_id AND r.scope_id=t.scope_id AND r.incarnation=t.incarnation AND r.access_version=t.access_version
 AND r.lookup_key=t.final_key AND r.kind='media' AND e.state='owned' AND s.step_id='media-verify' AND s.state='claimed' AND s.request_digest=?`)
      .bind(sourceVersion, copyDigest, ticket.ticketDigest, mutation.operationId, mutation.nonce, verifyDigest).run();
    if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async publish(ticket: IMediaTicketRecord, mutation: IResourceMutation): Promise<void> {
    const result = await this.db.prepare(`UPDATE media_upload_publications SET state='published' WHERE ticket_digest=? AND operation_id=? AND state='sealed'
AND EXISTS (SELECT 1 FROM resource_mutations m JOIN resource_execution e ON e.operation_id=m.operation_id
 JOIN resource_execution_steps s ON s.operation_id=m.operation_id
 WHERE m.operation_id=media_upload_publications.operation_id AND m.nonce=? AND m.state='completed'
 AND e.state='finished' AND s.step_id='media-copy' AND s.state='completed' AND s.request_digest=media_upload_publications.copy_digest)`)
      .bind(ticket.ticketDigest, mutation.operationId, mutation.nonce).run();
    if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}
