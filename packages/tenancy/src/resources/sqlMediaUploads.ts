import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IIdentityContinuation } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IResourceAuthorityCheck, IResourceOwnership } from './model';
import {
  RESOURCE_AUTHORITY_CTE,
  RESOURCE_CURRENT_GUARD,
  RESOURCE_FAMILY_GUARD,
} from './reserveSql';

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

export type TMediaIssueDirectResult = { readonly ok: true; readonly ownership: IResourceOwnership }
  | { readonly ok: false; readonly code: 'FORBIDDEN' | 'CONFLICT' | 'QUOTA' };

const columns = ['ticket_digest', 'project_id', 'resource_id', 'incarnation', 'scope_id', 'access_version', 'owner_person_id', 'owner_proof_digest',
  'continuation_json', 'source_key', 'source_generation', 'command_digest', 'expected_sha256', 'size', 'content_type', 'staging_key', 'final_key', 'issue_operation_id', 'publish_operation_id', 'expires_at_ms'];
const keys = ['ticketDigest', 'projectId', 'resourceId', 'incarnation', 'scopeId', 'accessVersion', 'ownerPersonId', 'ownerProofDigest',
  'continuation', 'sourceKey', 'sourceGeneration', 'commandDigest', 'sha256', 'size', 'type', 'stagingKey', 'finalKey', 'issueOperationId', 'publishOperationId', 'expiresAtMs'] as const;

// Keep the full authority guard in one statement, but prevent SQLite from flattening
// it into the ticket-specific checks and exceeding workerd's expression depth limit.
const MEDIA_AUTHORITY_CTE = `${RESOURCE_AUTHORITY_CTE}, media_authority AS MATERIALIZED (
  SELECT p.id AS project_id FROM input i, clock t
  JOIN projects p ON p.id = ?
  JOIN project_access_versions v ON v.project_id = p.id
  JOIN project_resource_catalogues c ON c.project_id = p.id
  JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
  WHERE (1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD})
)`;
const LIVE_UPLOAD_AUTHORITY = `SELECT 1 AS ok FROM media_authority a, clock t
WHERE ? > t.now_ms
  AND EXISTS (SELECT 1 FROM project_scopes sc WHERE sc.project_id = a.project_id AND sc.id = ?)
  AND EXISTS (SELECT 1 FROM project_media_storage_bindings b WHERE b.project_id = a.project_id)`;
const AUTHORITY_GATE_SQL = `${MEDIA_AUTHORITY_CTE}INSERT INTO project_io_assert (required)
SELECT NULL WHERE NOT EXISTS (${LIVE_UPLOAD_AUTHORITY})`;
const AUTHORITY_LIVE_SQL = `${MEDIA_AUTHORITY_CTE}${LIVE_UPLOAD_AUTHORITY}`;
const ASSERT_CHANGED_SQL = 'INSERT INTO project_io_assert (required) SELECT NULL WHERE changes() <> 1';

function isGuardError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /project_io_assert|constraint failed|media requires a known physical binding/i.test(message);
}

/** Internal primary SQL only. This class/ledger is never exposed to application modules. */
export class SqlMediaUploads {
  constructor(private readonly db: ISqlDatabase) {}

  async read(ticketDigest: string): Promise<IMediaTicketRecord | null> {
    const row = await this.db.prepare('SELECT * FROM media_upload_tickets WHERE ticket_digest = ?').bind(ticketDigest).first<Record<string, unknown>>();
    return row ? Object.fromEntries(keys.map((key, index) => [key, key === 'continuation' ? JSON.parse(row[columns[index]] as string) as IIdentityContinuation : row[columns[index]]])) as unknown as IMediaTicketRecord : null;
  }

  private static assertTicketStrings(authority: IResourceAuthorityCheck, ticket: IMediaTicketRecord): void {
    const validStrings = Boolean(authority?.proof && authority?.catalogue && ticket)
      && [ticket.ticketDigest, ticket.projectId, ticket.resourceId, ticket.incarnation, ticket.scopeId, ticket.ownerPersonId,
        ticket.ownerProofDigest, ticket.sourceKey, ticket.commandDigest, ticket.sha256, ticket.type, ticket.stagingKey,
        ticket.finalKey, ticket.issueOperationId, ticket.publishOperationId].every((value) => AccessPassPolicy.text(value, 512));
    if (!validStrings) throw new IdentityError('INVALID_PASS');
  }

  private static async assertTicketValid(authority: IResourceAuthorityCheck, ticket: IMediaTicketRecord): Promise<void> {
    SqlMediaUploads.assertTicketStrings(authority, ticket);
    const validBounds = ticket.accessVersion === 1
      && Number.isSafeInteger(ticket.size) && ticket.size > 0 && ticket.size <= 104857600
      && Number.isSafeInteger(ticket.sourceGeneration) && ticket.sourceGeneration >= 1
      && Number.isSafeInteger(ticket.expiresAtMs) && ticket.expiresAtMs > 0
      && Boolean(ticket.continuation) && ticket.expiresAtMs <= ticket.continuation.expiresAtMs;
    const matchesAuthority = ticket.ownerPersonId === authority.proof.personId
      && ticket.sourceKey === authority.catalogue.sourceKey
      && ticket.sourceGeneration === authority.catalogue.sourceGeneration;
    if (!validBounds || !matchesAuthority || ticket.ownerProofDigest !== await ProjectCataloguePolicy.hash(JSON.stringify(authority.proof))) {
      throw new IdentityError('INVALID_PASS');
    }
  }

  /** Lock-free single-batch CAS: verify live authority + scope + storage binding, create media ownership, and record upload ticket. */
  async issueDirect(authority: IResourceAuthorityCheck, ticket: IMediaTicketRecord, metadata?: { originalName: string; createdAt: number }): Promise<TMediaIssueDirectResult> {
    await SqlMediaUploads.assertTicketValid(authority, ticket);

    const authorityJson = JSON.stringify(authority);
    const proofJson = JSON.stringify(authority.proof);
    try {
      await this.db.batch([
        this.db.prepare(AUTHORITY_GATE_SQL).bind(authorityJson, '{}', '', proofJson, ticket.projectId, ticket.expiresAtMs, ticket.scopeId),
        this.db.prepare(
          'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) '
          + 'SELECT ?, ?, \'media\', ?, ?, ?, 1, \'live\' '
          + 'WHERE NOT EXISTS (SELECT 1 FROM resource_ownership WHERE project_id = ? AND kind = \'media\' AND lookup_key = ? AND state = \'live\')',
        ).bind(ticket.projectId, ticket.resourceId, ticket.finalKey, ticket.incarnation, ticket.scopeId, ticket.projectId, ticket.finalKey),
        this.db.prepare(ASSERT_CHANGED_SQL),
        this.db.prepare(`INSERT INTO media_upload_tickets (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
          .bind(...keys.map((key) => key === 'continuation' ? JSON.stringify(ticket[key]) : ticket[key])),
        this.db.prepare(ASSERT_CHANGED_SQL),
        this.db.prepare('INSERT INTO media_library (project_id, resource_id, original_name, created_at, search_text) VALUES (?, ?, ?, ?, ?)')
          .bind(
            ticket.projectId,
            ticket.resourceId,
            metadata?.originalName ?? null,
            metadata?.createdAt ?? null,
            (metadata?.originalName ?? '').toLowerCase(),
          ),
      ]);
      return {
        ok: true,
        ownership: {
          projectId: ticket.projectId,
          resourceId: ticket.resourceId,
          kind: 'media',
          lookupKey: ticket.finalKey,
          incarnation: ticket.incarnation,
          scopeId: ticket.scopeId,
          accessVersion: 1,
          state: 'live',
        },
      };
    } catch (error) {
      if (String(error).includes('media_project_quota')) return { ok: false, code: 'QUOTA' };
      if (!isGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const live = await this.db.prepare(AUTHORITY_LIVE_SQL)
        .bind(authorityJson, '{}', '', proofJson, ticket.projectId, ticket.expiresAtMs, ticket.scopeId)
        .first<{ ok: number }>();
      return { ok: false, code: live?.ok === 1 ? 'CONFLICT' : 'FORBIDDEN' };
    }
  }
}
