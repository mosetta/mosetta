import type { TContentKind } from '@mosetta/content';
import type { ISqlDatabase, ISqlStatement } from '../../sql';
import type { IResourceOwnership } from '../model';
import {
  RESOURCE_AUTHORITY_CTE,
  RESOURCE_CURRENT_GUARD,
  RESOURCE_FAMILY_GUARD,
} from '../reserveSql';
import { SqlResourceOwnership } from '../sqlOwnership';
import type { IResourceOwnershipRow } from '../sqlOwnership';
import type { TContentManifestFailure } from './recordTypes';

// Keep the audited SQLite guard fragments intact with bounded Boolean AST depth.
const LIVE_AUTHORITY_WHERE = `(1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD})`;
const AUTHORITY_EXISTS_SQL = `SELECT 1 FROM input i, clock t
JOIN projects p ON p.id = ?
JOIN project_access_versions v ON v.project_id = p.id
JOIN project_resource_catalogues c ON c.project_id = p.id
JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
WHERE ${LIVE_AUTHORITY_WHERE}`;
const AUTHORITY_GATE_SQL = `${RESOURCE_AUTHORITY_CTE}INSERT INTO project_io_assert (required)
SELECT NULL WHERE NOT EXISTS (${AUTHORITY_EXISTS_SQL})`;
const ASSERT_CHANGED_SQL = 'INSERT INTO project_io_assert (required) SELECT NULL WHERE changes() <> 1';

export interface IOwnershipAndEntity {
  readonly ownership: IResourceOwnership | null;
  readonly entity: { readonly deleted: number; readonly locked: number; readonly kind: TContentKind; readonly name: string } | null;
}

export interface IEntityMutationRef {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
}

export interface IInsertDraftParams extends IEntityMutationRef {
  readonly draftId: string;
  readonly baseRev: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt: string | null;
  readonly title: string | null;
  readonly pattern: string | null;
  readonly nowMs: number;
}

export interface ILiveEntityHeadBumpParams {
  readonly projectId: string;
  readonly resourceId: string;
  readonly generation: string;
  readonly nowMs: number;
}

export type TEntityFailureDiagnosis
  = | { readonly matched: true; readonly failure: TContentManifestFailure }
    | { readonly matched: false; readonly ownership: IResourceOwnership; readonly entity: NonNullable<IOwnershipAndEntity['entity']> };

/** Shared SQL authority fences, CAS assertions, and failure diagnostics for content manifest stores. */
export class ContentManifestGuard {
  constructor(private readonly db: ISqlDatabase) {}

  static isBatchGuardError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /project_io_assert|constraint failed|invalid resource ownership transition|media reference deleted/i.test(message);
  }

  authorityGate(authorityJson: string, projectId: string): ISqlStatement {
    return this.db.prepare(AUTHORITY_GATE_SQL).bind(authorityJson, '{}', '', '', projectId);
  }

  assertChanged(): ISqlStatement {
    return this.db.prepare(ASSERT_CHANGED_SQL);
  }

  async isAuthorityLive(authorityJson: string, projectId: string): Promise<boolean> {
    const row = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}${AUTHORITY_EXISTS_SQL}`)
      .bind(authorityJson, '{}', '', '', projectId)
      .first<Record<string, unknown>>();
    return row !== null;
  }

  async readOwnershipAndEntity(projectId: string, resourceId: string): Promise<IOwnershipAndEntity> {
    const ownershipRow = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND resource_id = ?')
      .bind(projectId, resourceId)
      .first<IResourceOwnershipRow>();
    const entityRow = await this.db.prepare('SELECT deleted, locked, kind, name FROM project_content_entities WHERE project_id = ? AND resource_id = ?')
      .bind(projectId, resourceId)
      .first<{ deleted: number; locked: number; kind: TContentKind; name: string }>();
    return {
      ownership: ownershipRow ? SqlResourceOwnership.of(ownershipRow) : null,
      entity: entityRow,
    };
  }

  /** Classifies common authority/existence/lock/version failures after a guarded batch aborts. */
  async diagnoseEntityFailure(
    authorityJson: string,
    target: IEntityMutationRef,
    checkVersion = true,
  ): Promise<TEntityFailureDiagnosis> {
    if (!(await this.isAuthorityLive(authorityJson, target.projectId))) {
      return { matched: true, failure: { ok: false, code: 'FORBIDDEN' } };
    }
    const { ownership, entity } = await this.readOwnershipAndEntity(target.projectId, target.resourceId);
    if (!ownership || !entity || ownership.state !== 'live' || entity.deleted === 1) {
      return { matched: true, failure: { ok: false, code: 'NOT_FOUND' } };
    }
    if (entity.locked === 1) {
      return { matched: true, failure: { ok: false, code: 'LOCKED' } };
    }
    if (checkVersion && (ownership.incarnation !== target.incarnation || ownership.accessVersion !== target.accessVersion)) {
      return { matched: true, failure: { ok: false, code: 'CONFLICT' } };
    }
    return { matched: false, ownership, entity };
  }

  insertDraftStatement(params: IInsertDraftParams): ISqlStatement {
    return this.db.prepare(
      'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
      + 'SELECT r.project_id, r.resource_id, ?, 1, ?, ?, ?, ?, ?, ?, ? '
      + 'FROM resource_ownership r '
      + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
      + 'WHERE r.project_id = ? AND r.resource_id = ? AND r.incarnation = ? AND r.access_version = ? '
      + 'AND r.state = \'live\' '
      + 'AND e.deleted = 0 AND e.locked = 0 '
      + 'AND NOT EXISTS (SELECT 1 FROM project_content_drafts d WHERE d.project_id = r.project_id AND d.resource_id = r.resource_id AND d.draft_id = ?)',
    ).bind(
      params.draftId,
      params.baseRev,
      params.blobKey,
      params.blobSha256,
      params.createdAt,
      params.title,
      params.pattern,
      params.nowMs,
      params.projectId,
      params.resourceId,
      params.incarnation,
      params.accessVersion,
      params.draftId,
    );
  }

  liveEntityHeadBumpStatement(params: ILiveEntityHeadBumpParams): ISqlStatement {
    return this.db.prepare(
      'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
      + 'SELECT e.project_id, 1, ?, \'{}\', 0, ? FROM project_content_entities e '
      + 'WHERE e.project_id = ? AND e.resource_id = ? AND e.live_rev IS NOT NULL '
      + 'ON CONFLICT (project_id) DO UPDATE SET '
      + 'revision = project_content_heads.revision + 1, '
      + 'generation = excluded.generation, '
      + 'updated_at_ms = excluded.updated_at_ms',
    ).bind(params.generation, params.nowMs, params.projectId, params.resourceId);
  }
}
