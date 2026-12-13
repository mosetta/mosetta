import type { ISiteManifest } from '@mosetta/content';
import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../../sql';
import type { IResourceAuthorityCheck } from '../model';
import { ContentManifestGuard } from './guard';
import type { IEntityMutationRef } from './guard';
import type { TContentManifestFailure } from './recordTypes';
import type {
  IContentDeleteEntityInput,
  IContentMoveEntityInput,
  TContentDeleteEntityResult,
  TContentMoveEntityResult,
} from './mutationTypes';
import { ContentManifestValidator, MAX_ACCESS_VERSION } from './validators';

/** Atomic delete (tombstone) and zero-copy move/rename operations for content entities. */
export class ContentManifestEntityLifecycleStore {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly guard: ContentManifestGuard,
    private readonly now: () => number,
  ) {}

  async detachPalette(
    authority: IResourceAuthorityCheck,
    input: IEntityMutationRef,
  ): Promise<{ readonly ok: true } | TContentManifestFailure> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    ContentManifestValidator.assertEntityTarget(input);
    try {
      await this.db.batch([
        this.guard.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          // Retain a detached prefab's original binding for managed pages that still refer to it.
          'UPDATE project_content_entities SET locked = 0, palette_origin_json = CASE WHEN kind = \'prefabs\' THEN palette_origin_json END '
          + 'WHERE project_id = ? AND resource_id = ? AND deleted = 0 AND locked = 1 AND palette_origin_json IS NOT NULL '
          + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
          + 'WHERE r.project_id = project_content_entities.project_id AND r.resource_id = project_content_entities.resource_id '
          + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\')',
        ).bind(input.projectId, input.resourceId, input.incarnation, input.accessVersion),
        this.guard.assertChanged(),
      ]);
      return { ok: true };
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.guard.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      return { ok: false, code: 'CONFLICT' };
    }
  }

  async deleteEntity(
    authority: IResourceAuthorityCheck,
    input: IContentDeleteEntityInput,
    buildManifest: (projectId: string) => Promise<ISiteManifest>,
  ): Promise<TContentDeleteEntityResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    ContentManifestValidator.assertEntityTarget(input);
    if (!AccessPassPolicy.text(input.generation, 256)) throw new IdentityError('INVALID_REQUEST');
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);

    let results: { meta: { changes?: number } }[];
    try {
      results = await this.db.batch([
        this.guard.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'UPDATE project_content_entities SET deleted = 1 '
          + 'WHERE project_id = ? AND resource_id = ? AND deleted = 0 AND locked = 0 '
          + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
          + 'WHERE r.project_id = project_content_entities.project_id AND r.resource_id = project_content_entities.resource_id '
          + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
          + `AND r.access_version < ${MAX_ACCESS_VERSION})`,
        ).bind(input.projectId, input.resourceId, input.incarnation, input.accessVersion),
        this.guard.assertChanged(),
        this.db.prepare(
          'UPDATE resource_ownership SET state = \'tombstone\', scope_id = NULL, access_version = access_version + 1 '
          + 'WHERE project_id = ? AND resource_id = ? AND incarnation = ? AND access_version = ? '
          + `AND state = 'live' AND access_version < ${MAX_ACCESS_VERSION}`,
        ).bind(input.projectId, input.resourceId, input.incarnation, input.accessVersion),
        this.guard.assertChanged(),
        this.db.prepare('DELETE FROM project_content_drafts WHERE project_id = ? AND resource_id = ?')
          .bind(input.projectId, input.resourceId),
        this.db.prepare(
          'INSERT OR IGNORE INTO project_content_gone (project_id, pattern) '
          + 'SELECT e.project_id, v.pattern FROM project_content_entities e '
          + 'JOIN project_content_versions v ON v.project_id = e.project_id AND v.resource_id = e.resource_id AND v.rev = e.live_rev '
          + 'WHERE e.project_id = ? AND e.resource_id = ? AND e.kind = \'pages\' '
          + 'AND e.live_rev IS NOT NULL AND v.pattern IS NOT NULL '
          + 'AND NOT EXISTS ('
          + '  SELECT 1 FROM project_content_entities other '
          + '  JOIN project_content_versions ov ON ov.project_id = other.project_id AND ov.resource_id = other.resource_id AND ov.rev = other.live_rev '
          + '  WHERE other.project_id = e.project_id AND other.kind = \'pages\' AND other.deleted = 0 '
          + '  AND other.resource_id <> e.resource_id AND ov.pattern = v.pattern'
          + ')',
        ).bind(input.projectId, input.resourceId),
        this.guard.liveEntityHeadBumpStatement({
          projectId: input.projectId,
          resourceId: input.resourceId,
          generation: input.generation,
          nowMs,
        }),
      ]);
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const diagnosis = await this.guard.diagnoseEntityFailure(authorityJson, input, false);
      return diagnosis.matched ? diagnosis.failure : { ok: false, code: 'CONFLICT' };
    }

    const wasLive = (results[7]?.meta.changes ?? 0) === 1;
    const manifest = await buildManifest(input.projectId);
    return { ok: true, wasLive, revision: manifest.revision, generation: manifest.generation, manifest };
  }

  private async diagnoseMoveFailure(
    authorityJson: string,
    input: IContentMoveEntityInput,
    nextName: string | null,
  ): Promise<TContentMoveEntityResult> {
    const diagnosis = await this.guard.diagnoseEntityFailure(authorityJson, input);
    if (diagnosis.matched) return diagnosis.failure;
    const scope = await this.db.prepare('SELECT 1 AS ok FROM project_scopes WHERE project_id = ? AND id = ?')
      .bind(input.projectId, input.scopeId)
      .first<{ ok: number }>();
    if (!scope) return { ok: false, code: 'NOT_FOUND' };
    if (nextName !== null) {
      const occupied = await this.db.prepare(
        'SELECT 1 AS hit FROM project_content_entities WHERE project_id = ? AND kind = ? AND name = ? AND resource_id <> ? AND deleted = 0 '
        + 'UNION ALL SELECT 1 AS hit FROM resource_ownership WHERE project_id = ? AND kind = ? AND lookup_key = ? AND resource_id <> ? AND state = \'live\' LIMIT 1',
      ).bind(
        input.projectId, diagnosis.entity.kind, nextName, input.resourceId,
        input.projectId, diagnosis.entity.kind, `${diagnosis.entity.kind}/${nextName}`, input.resourceId,
      ).first<{ hit: number }>();
      if (occupied) return { ok: false, code: 'EXISTS' };
    }
    return { ok: false, code: 'CONFLICT' };
  }

  async moveEntity(
    authority: IResourceAuthorityCheck,
    input: IContentMoveEntityInput,
    buildManifest: (projectId: string) => Promise<ISiteManifest>,
  ): Promise<TContentMoveEntityResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    ContentManifestValidator.assertEntityTarget(input);
    if (!AccessPassPolicy.text(input.scopeId, 512) || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    if (input.name !== undefined) ContentManifestValidator.assertEntityName(input.name);
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);
    const nextName = input.name ?? null;

    let results: { meta: { changes?: number } }[];
    try {
      results = await this.db.batch([
        this.guard.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'UPDATE project_content_entities SET name = COALESCE(?, name) '
          + 'WHERE project_id = ? AND resource_id = ? AND deleted = 0 AND locked = 0 '
          + 'AND EXISTS (SELECT 1 FROM project_scopes WHERE project_id = project_content_entities.project_id AND id = ?) '
          + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
          + 'WHERE r.project_id = project_content_entities.project_id AND r.resource_id = project_content_entities.resource_id '
          + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
          + `AND r.access_version < ${MAX_ACCESS_VERSION}) `
          + 'AND (? IS NULL OR ('
          + '  NOT EXISTS (SELECT 1 FROM project_content_entities other '
          + '    WHERE other.project_id = project_content_entities.project_id AND other.kind = project_content_entities.kind '
          + '    AND other.name = ? AND other.resource_id <> project_content_entities.resource_id AND other.deleted = 0) '
          + '  AND NOT EXISTS (SELECT 1 FROM resource_ownership target '
          + '    WHERE target.project_id = project_content_entities.project_id AND target.kind = project_content_entities.kind '
          + '    AND target.lookup_key = project_content_entities.kind || \'/\' || ? AND target.resource_id <> project_content_entities.resource_id AND target.state = \'live\')'
          + '))',
        ).bind(
          nextName, input.projectId, input.resourceId, input.scopeId,
          input.incarnation, input.accessVersion, nextName, nextName, nextName,
        ),
        this.guard.assertChanged(),
        this.db.prepare(
          'UPDATE resource_ownership SET '
          + 'lookup_key = kind || \'/\' || (SELECT e.name FROM project_content_entities e WHERE e.project_id = resource_ownership.project_id AND e.resource_id = resource_ownership.resource_id), '
          + 'scope_id = ?, '
          + 'access_version = access_version + 1 '
          + 'WHERE project_id = ? AND resource_id = ? AND incarnation = ? AND access_version = ? '
          + `AND state = 'live' AND access_version < ${MAX_ACCESS_VERSION}`,
        ).bind(input.scopeId, input.projectId, input.resourceId, input.incarnation, input.accessVersion),
        this.guard.assertChanged(),
        this.guard.liveEntityHeadBumpStatement({
          projectId: input.projectId,
          resourceId: input.resourceId,
          generation: input.generation,
          nowMs,
        }),
      ]);
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return this.diagnoseMoveFailure(authorityJson, input, nextName);
    }

    const wasLive = (results[5]?.meta.changes ?? 0) === 1;
    const manifest = await buildManifest(input.projectId);
    return {
      ok: true,
      accessVersion: input.accessVersion + 1,
      wasLive,
      revision: manifest.revision,
      generation: manifest.generation,
      manifest,
    };
  }
}
