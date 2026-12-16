import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IResourceAuthorityCheck, IResourceOwnership } from './model';
import { SqlResourceOwnership } from './sqlOwnership';
import type { IResourceOwnershipRow } from './sqlOwnership';
import {
  RESOURCE_AUTHORITY_CTE,
  RESOURCE_CURRENT_GUARD,
  RESOURCE_FAMILY_GUARD,
} from './reserveSql';
import type {
  IMediaCompleteDirectInput,
  IMediaPublicationRecord32,
  IMediaPublishDirectInput,
  IMediaSavedRecord,
  TMediaCompleteDirectResult,
  TMediaPublishDirectResult,
} from './mediaResourceModel';

const assetColumns = ['project_id', 'resource_id', 'incarnation', 'completion_operation_id', 'source_key', 'source_generation', 'saved_key', 'saved_version', 'sha256', 'size', 'content_type', 'md5', 'final_key'];
const assetKeys = ['projectId', 'resourceId', 'incarnation', 'completionOperationId', 'sourceKey', 'sourceGeneration', 'savedKey', 'savedVersion', 'sha256', 'size', 'type', 'md5', 'finalKey'] as const;

const LIVE_AUTHORITY_WHERE = `(1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD})`;
const CONTINUATION_LIVE_WHERE = `t.expires_at_ms > t_clock.now_ms
  AND json_extract(t.continuation_json, '$.expiresAtMs') >= t.expires_at_ms
  AND EXISTS (
    SELECT 1 FROM identity_sessions orig
    WHERE orig.id = json_extract(t.continuation_json, '$.session.id')
      AND orig.person_id = t.owner_person_id
      AND orig.kind = json_extract(t.continuation_json, '$.session.kind')
      AND orig.grant_id IS json_extract(t.continuation_json, '$.session.grantId')
      AND orig.created_at = json_extract(t.continuation_json, '$.session.createdAt')
      AND orig.expires_at = json_extract(t.continuation_json, '$.session.expiresAt')
      AND orig.revoked_at IS NULL
      AND orig.expires_at * 1000 > t_clock.now_ms
  )
  AND NOT EXISTS (
    SELECT 1 FROM json_each(t.continuation_json, '$.grants') old
    WHERE NOT EXISTS (
      SELECT 1 FROM identity_grants g
      WHERE g.id = json_extract(old.value, '$.id')
        AND g.person_id = t.owner_person_id
        AND g.session_id = json_extract(t.continuation_json, '$.session.id')
        AND g.kind = json_extract(old.value, '$.kind')
        AND g.audience = json_extract(old.value, '$.audience')
        AND g.issued_at = json_extract(old.value, '$.issuedAt')
        AND g.expires_at = json_extract(old.value, '$.expiresAt')
        AND g.expires_at * 1000 > t_clock.now_ms
        AND g.revoked_at IS NULL
        AND g.parent_id IS json_extract(old.value, '$.parentId')
        AND g.parent_token_id IS json_extract(old.value, '$.parentTokenId')
        AND json(g.ceiling) = json_extract(old.value, '$.ceiling')
    )
  )
  AND EXISTS (
    SELECT 1 FROM json_each(t.continuation_json, '$.floor') f
    WHERE json_extract(f.value, '$.projectId') = t.project_id
      AND json_extract(f.value, '$.permission') = 'content.edit'
      AND json_extract(f.value, '$.scopeId') = t.scope_id
  )`;

export const AUTHORITY_GATE_SQL = `${RESOURCE_AUTHORITY_CTE}INSERT INTO project_io_assert (required)
SELECT NULL WHERE NOT EXISTS (
  SELECT 1 FROM input i, clock t
  JOIN projects p ON p.id = ?
  JOIN project_access_versions v ON v.project_id = p.id
  JOIN project_resource_catalogues c ON c.project_id = p.id
  JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
  WHERE ${LIVE_AUTHORITY_WHERE}
)`;

const COMPLETE_TICKET_GATE_SQL = `${RESOURCE_AUTHORITY_CTE}INSERT INTO project_io_assert (required)
SELECT NULL WHERE NOT EXISTS (
  SELECT 1 FROM clock t_clock
  JOIN media_upload_tickets t ON t.ticket_digest = ?
  JOIN resource_ownership r ON r.project_id = t.project_id AND r.resource_id = t.resource_id
  WHERE t.project_id = ? AND t.resource_id = ? AND t.incarnation = ?
    AND t.scope_id = ? AND t.access_version = ? AND t.source_key = ? AND t.source_generation = ?
    AND r.kind = 'media' AND r.state = 'live' AND r.incarnation = t.incarnation
    AND r.scope_id = t.scope_id AND r.access_version = t.access_version AND r.lookup_key = t.final_key
    AND ${CONTINUATION_LIVE_WHERE}
)`;

const PUBLISH_ASSET_GATE_SQL = `INSERT INTO project_io_assert (required)
SELECT NULL WHERE NOT EXISTS (
  SELECT 1 FROM media_saved_resources a
  JOIN resource_ownership r ON r.project_id = a.project_id AND r.resource_id = a.resource_id
  WHERE a.project_id = ? AND a.resource_id = ? AND a.incarnation = ?
    AND a.saved_version = ? AND a.sha256 = ?
    AND r.kind = 'media' AND r.state = 'live' AND r.scope_id IS NOT NULL
    AND r.incarnation = a.incarnation AND r.access_version = ?
)`;

const AUTHORITY_LIVE_SQL = `${RESOURCE_AUTHORITY_CTE}SELECT 1 AS ok FROM input i, clock t
JOIN projects p ON p.id = ?
JOIN project_access_versions v ON v.project_id = p.id
JOIN project_resource_catalogues c ON c.project_id = p.id
JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
WHERE ${LIVE_AUTHORITY_WHERE}`;

function isGuardError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /project_io_assert|constraint failed/i.test(message);
}

export function assetOf(row: Record<string, unknown>): IMediaSavedRecord {
  return Object.fromEntries(assetKeys.map((key, index) => [key, row[assetColumns[index]]])) as unknown as IMediaSavedRecord;
}

/** Primary Root ledger only. A completed save is not a personal uploader ACL. */
export class SqlMediaResources {
  constructor(private readonly db: ISqlDatabase) {}

  async saved(projectId: string, resourceId: string): Promise<IMediaSavedRecord | null> {
    const row = await this.db.prepare('SELECT * FROM media_saved_resources WHERE project_id = ? AND resource_id = ?')
      .bind(projectId, resourceId).first<Record<string, unknown>>();
    return row ? assetOf(row) : null;
  }

  async findByLookup(projectId: string, finalKey: string): Promise<IMediaSavedRecord | null> {
    const row = await this.db.prepare('SELECT * FROM media_saved_resources WHERE project_id = ? AND final_key = ?')
      .bind(projectId, finalKey).first<Record<string, unknown>>();
    return row ? assetOf(row) : null;
  }

  async publication(projectId: string, resourceId: string): Promise<IMediaPublicationRecord32 | null> {
    const row = await this.db.prepare('SELECT * FROM media_resource_publications WHERE project_id = ? AND resource_id = ?')
      .bind(projectId, resourceId).first<Record<string, unknown>>();
    return row ? {
      projectId: row.project_id as string,
      resourceId: row.resource_id as string,
      incarnation: row.incarnation as string,
      operationId: row.operation_id as string,
      copyDigest: row.copy_digest as string,
      publicUrl: row.public_url as string,
      publicVersion: row.public_version as string | null,
      requestDigest: row.request_digest as string | null,
      state: row.state as 'sealed' | 'published',
    } : null;
  }

  private static assertCompleteInput(authority: IResourceAuthorityCheck, input: IMediaCompleteDirectInput): void {
    const ticket = input?.ticket;
    if (!authority?.proof || !authority?.catalogue || !ticket
      || ![ticket.ticketDigest, ticket.projectId, ticket.resourceId, ticket.incarnation, ticket.scopeId,
        ticket.sourceKey, ticket.publishOperationId, input.savedKey, input.savedVersion].every((value) => AccessPassPolicy.text(value, 512))
      || (input.md5 !== null && !AccessPassPolicy.text(input.md5, 256))
      || !Number.isSafeInteger(ticket.accessVersion) || ticket.accessVersion < 1
      || !Number.isSafeInteger(ticket.sourceGeneration) || ticket.sourceGeneration < 1) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  private async isAuthorityLive(authorityJson: string, proofJson: string, projectId: string): Promise<boolean> {
    const live = await this.db.prepare(AUTHORITY_LIVE_SQL)
      .bind(authorityJson, '{}', '', proofJson, projectId)
      .first<{ ok: number }>();
    return live?.ok === 1;
  }

  private async diagnoseCompleteFailure(
    authorityJson: string,
    proofJson: string,
    ticket: IMediaCompleteDirectInput['ticket'],
  ): Promise<TMediaCompleteDirectResult> {
    if (!(await this.isAuthorityLive(authorityJson, proofJson, ticket.projectId))) return { ok: false, code: 'FORBIDDEN' };
    const ownership = await this.db.prepare(
      'SELECT incarnation, scope_id, access_version, state FROM resource_ownership WHERE project_id = ? AND resource_id = ?',
    ).bind(ticket.projectId, ticket.resourceId).first<{ incarnation: string; scope_id: string | null; access_version: number; state: string }>();
    if (!ownership || ownership.state !== 'live' || ownership.incarnation !== ticket.incarnation
      || ownership.scope_id !== ticket.scopeId || ownership.access_version !== ticket.accessVersion) {
      return { ok: false, code: 'CONFLICT' };
    }
    return { ok: false, code: 'FORBIDDEN' };
  }

  /** Lock-free single-batch CAS: verify live authority + uploader continuation + ownership and record saved media bytes. */
  async completeDirect(authority: IResourceAuthorityCheck, input: IMediaCompleteDirectInput): Promise<TMediaCompleteDirectResult> {
    SqlMediaResources.assertCompleteInput(authority, input);
    const { ticket } = input;
    const authorityJson = JSON.stringify(authority);
    const proofJson = JSON.stringify(authority.proof);
    try {
      const results = await this.db.batch([
        this.db.prepare(AUTHORITY_GATE_SQL).bind(authorityJson, '{}', '', proofJson, ticket.projectId),
        this.db.prepare(COMPLETE_TICKET_GATE_SQL).bind(
          authorityJson, '{}', '', proofJson,
          ticket.ticketDigest, ticket.projectId, ticket.resourceId, ticket.incarnation,
          ticket.scopeId, ticket.accessVersion, ticket.sourceKey, ticket.sourceGeneration,
        ),
        this.db.prepare(
          `INSERT INTO media_saved_resources (${assetColumns.join(',')}) `
          + 'SELECT t.project_id, t.resource_id, t.incarnation, t.publish_operation_id, t.source_key, t.source_generation, '
          + '?, ?, t.expected_sha256, t.size, t.content_type, ?, t.final_key '
          + 'FROM media_upload_tickets t WHERE t.ticket_digest = ? '
          + 'ON CONFLICT (project_id, resource_id) DO NOTHING',
        ).bind(input.savedKey, input.savedVersion, input.md5, ticket.ticketDigest),
      ]);
      const asset = await this.saved(ticket.projectId, ticket.resourceId);
      if (!asset || asset.incarnation !== ticket.incarnation || asset.completionOperationId !== ticket.publishOperationId) {
        return { ok: false, code: 'CONFLICT' };
      }
      return { ok: true, asset, repeated: (results[2]?.meta.changes ?? 0) !== 1 };
    } catch (error) {
      if (!isGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return this.diagnoseCompleteFailure(authorityJson, proofJson, ticket);
    }
  }

  private static assertPublishInput(authority: IResourceAuthorityCheck, input: IMediaPublishDirectInput): void {
    if (!authority?.proof || !authority?.catalogue || !input
      || ![input.projectId, input.resourceId, input.incarnation, input.savedVersion, input.sha256,
        input.operationId, input.copyDigest, input.publicUrl, input.publicVersion, input.requestDigest].every((value) => AccessPassPolicy.text(value, 2048))
      || !Number.isSafeInteger(input.accessVersion) || input.accessVersion < 1) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  /** Lock-free single-batch CAS: verify live authority + saved asset + live ownership and record published CDN copy. */
  async publishDirect(authority: IResourceAuthorityCheck, input: IMediaPublishDirectInput): Promise<TMediaPublishDirectResult> {
    SqlMediaResources.assertPublishInput(authority, input);
    const authorityJson = JSON.stringify(authority);
    const proofJson = JSON.stringify(authority.proof);
    try {
      const results = await this.db.batch([
        this.db.prepare(AUTHORITY_GATE_SQL).bind(authorityJson, '{}', '', proofJson, input.projectId),
        this.db.prepare(PUBLISH_ASSET_GATE_SQL).bind(
          input.projectId, input.resourceId, input.incarnation, input.savedVersion, input.sha256, input.accessVersion,
        ),
        this.db.prepare(
          'INSERT INTO media_resource_publications (project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'published\') '
          + 'ON CONFLICT (project_id, resource_id) DO NOTHING',
        ).bind(
          input.projectId, input.resourceId, input.incarnation, input.operationId,
          input.copyDigest, input.publicUrl, input.publicVersion, input.requestDigest,
        ),
      ]);
      const pub = await this.publication(input.projectId, input.resourceId);
      if (!pub || pub.state !== 'published' || pub.incarnation !== input.incarnation) {
        return { ok: false, code: 'CONFLICT' };
      }
      return { ok: true, publication: pub, repeated: (results[2]?.meta.changes ?? 0) !== 1 };
    } catch (error) {
      if (!isGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const live = await this.isAuthorityLive(authorityJson, proofJson, input.projectId);
      return { ok: false, code: live ? 'CONFLICT' : 'FORBIDDEN' };
    }
  }

  /** Commits the publisher's decision before an immutable public copy may be created. */
  async sealPublication(authority: IResourceAuthorityCheck, input: Omit<IMediaPublishDirectInput, 'publicVersion' | 'requestDigest'>): Promise<IMediaPublicationRecord32> {
    const auth = JSON.stringify(authority);
    try {
      await this.db.batch([
        this.db.prepare(AUTHORITY_GATE_SQL).bind(auth, '{}', '', JSON.stringify(authority.proof), input.projectId),
        this.db.prepare(PUBLISH_ASSET_GATE_SQL).bind(input.projectId, input.resourceId, input.incarnation, input.savedVersion, input.sha256, input.accessVersion),
        this.db.prepare(`INSERT INTO media_resource_publications
          (project_id, resource_id, incarnation, operation_id, copy_digest, public_url, state)
          VALUES (?, ?, ?, ?, ?, ?, 'sealed') ON CONFLICT(project_id, resource_id) DO NOTHING`)
          .bind(input.projectId, input.resourceId, input.incarnation, input.operationId, input.copyDigest, input.publicUrl),
      ]);
    } catch (error) {
      if (isGuardError(error)) throw new IdentityError('FORBIDDEN');
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const row = await this.publication(input.projectId, input.resourceId);
    if (!row || row.incarnation !== input.incarnation || row.copyDigest !== input.copyDigest || row.publicUrl !== input.publicUrl) {
      throw new IdentityError('FORBIDDEN');
    }
    return row;
  }

  async finishPublication(plan: IMediaPublicationRecord32, version: string, digest: string): Promise<void> {
    await this.db.prepare(`UPDATE media_resource_publications SET state='published', public_version=?, request_digest=?
      WHERE project_id=? AND resource_id=? AND incarnation=? AND operation_id=? AND copy_digest=? AND state='sealed'`)
      .bind(version, digest, plan.projectId, plan.resourceId, plan.incarnation, plan.operationId, plan.copyDigest).run();
    const result = await this.publication(plan.projectId, plan.resourceId);
    if (result?.state !== 'published' || result.operationId !== plan.operationId || result.publicVersion !== version || result.requestDigest !== digest) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async previewTargets(projectId: string, references: readonly { resourceId: string; incarnation: string }[]): Promise<{ ownership: IResourceOwnership; version: string; sha256: string }[]> {
    if (!references.length) return [];
    const { results } = await this.db.prepare(`SELECT o.*, s.saved_version, s.sha256, p.state AS publication
      FROM json_each(?) j
      JOIN resource_ownership o ON o.project_id=? AND o.resource_id=json_extract(j.value,'$.resourceId')
        AND o.incarnation=json_extract(j.value,'$.incarnation') AND o.kind='media' AND o.state='live' AND o.scope_id IS NOT NULL
      JOIN media_saved_resources s ON s.project_id=o.project_id AND s.resource_id=o.resource_id AND s.incarnation=o.incarnation
      LEFT JOIN media_resource_publications p ON p.project_id=o.project_id AND p.resource_id=o.resource_id AND p.incarnation=o.incarnation
      ORDER BY j.key`).bind(JSON.stringify(references), projectId)
      .all<IResourceOwnershipRow & { saved_version: string; sha256: string; publication: string | null }>();
    if (results.length !== references.length) throw new IdentityError('FORBIDDEN');
    return results.filter((row) => row.publication !== 'published').map((row) => ({
      ownership: SqlResourceOwnership.of(row), version: row.saved_version, sha256: row.sha256,
    }));
  }
}
