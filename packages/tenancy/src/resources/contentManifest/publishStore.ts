import { underFrozenRoute } from '@mosetta/content';
import type { ISiteManifest } from '@mosetta/content';
import { parsePattern, routePatternsConflict } from '@mosetta/core/internal';
import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '../../sql';
import type { IResourceAuthorityCheck } from '../model';
import { ContentManifestGuard } from './guard';
import { ContentManifestMappers } from './mappers';
import type { IContentManifestPublishInput, TContentPublishResult } from './mutationTypes';
import { ContentManifestValidator } from './validators';

/** Atomic version publishing and manifest head advancement for content entities. */
export class ContentManifestPublishStore {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly guard: ContentManifestGuard,
    private readonly now: () => number,
  ) {}

  private buildPublishStatements(params: {
    readonly authorityJson: string;
    readonly input: IContentManifestPublishInput;
    readonly pattern: string | null;
    readonly patternBlocked: boolean;
    readonly basePathIfNoRequiredQuery: string | null;
    readonly title: string | null;
    readonly nowMs: number;
  }): ISqlStatement[] {
    const { authorityJson, input, pattern, patternBlocked, basePathIfNoRequiredQuery, title, nowMs } = params;
    const statements: ISqlStatement[] = [
      this.guard.authorityGate(authorityJson, input.projectId),
      this.db.prepare(
        'UPDATE project_content_versions SET status = \'archived\' '
        + 'WHERE project_id = ? AND resource_id = ? AND status = \'published\' '
        + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
        + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
        + 'WHERE r.project_id = project_content_versions.project_id AND r.resource_id = project_content_versions.resource_id '
        + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
        + 'AND e.deleted = 0 AND e.locked = 0)',
      ).bind(input.projectId, input.resourceId, input.incarnation, input.accessVersion),
      this.db.prepare(
        'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) '
        + 'SELECT e.project_id, e.resource_id, e.next_rev, \'published\', ?, ?, ?, ?, ? '
        + 'FROM project_content_entities e '
        + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
        + 'WHERE e.project_id = ? AND e.resource_id = ? AND e.deleted = 0 AND e.locked = 0 '
        + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
        + 'AND (? IS NULL OR e.kind <> \'pages\' OR (? = 0 AND NOT EXISTS ('
        + '  SELECT 1 FROM project_content_entities other '
        + '  JOIN project_content_versions ov ON ov.project_id = other.project_id AND ov.resource_id = other.resource_id AND ov.rev = other.live_rev '
        + '  WHERE other.project_id = e.project_id AND other.kind = \'pages\' AND other.deleted = 0 '
        + '  AND other.resource_id <> e.resource_id AND (ov.pattern = ? OR (? IS NOT NULL AND ov.pattern = ?))'
        + ')))',
      ).bind(
        input.blobKey, input.blobSha256, pattern, ContentManifestMappers.serializeRootsEntry(input.rootsEntry), nowMs,
        input.projectId, input.resourceId, input.incarnation, input.accessVersion,
        pattern, patternBlocked ? 1 : 0, pattern, basePathIfNoRequiredQuery, basePathIfNoRequiredQuery,
      ),
      this.guard.assertChanged(),
      this.db.prepare(
        'UPDATE project_content_entities '
        + 'SET live_rev = next_rev, '
        + 'next_rev = next_rev + 1, '
        + 'names_json = CASE WHEN ? IS NOT NULL THEN json_set(COALESCE(names_json, \'{}\'), \'$."\' || next_rev || \'"\', ?) ELSE names_json END, '
        + 'type = CASE WHEN ? THEN ? ELSE type END, '
        + 'endpoint = CASE WHEN ? THEN ? ELSE endpoint END '
        + 'WHERE project_id = ? AND resource_id = ? AND deleted = 0 AND locked = 0',
      ).bind(
        title, title,
        input.type !== undefined ? 1 : 0, input.type ?? null,
        input.endpoint !== undefined ? 1 : 0, input.endpoint ?? null,
        input.projectId, input.resourceId,
      ),
      this.guard.assertChanged(),
    ];

    if (input.draftId !== undefined) {
      statements.push(
        this.db.prepare(
          'DELETE FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ? '
          + 'AND (seq = ? OR (? IS NULL AND blob_key = ? AND blob_sha256 = ?))',
        ).bind(input.projectId, input.resourceId, input.draftId, input.expectedDraftSeq ?? null,
          input.expectedDraftSeq ?? null, input.blobKey, input.blobSha256),
        this.guard.assertChanged(),
      );
    }
    if (pattern !== null) {
      statements.push(
        this.db.prepare('DELETE FROM project_content_gone WHERE project_id = ? AND pattern = ?')
          .bind(input.projectId, pattern),
      );
    }
    statements.push(
      this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, \'{}\', 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, nowMs),
      this.guard.assertChanged(),
    );
    return statements;
  }

  private async hasRouteConflict(projectId: string, resourceId: string, pattern: string): Promise<boolean> {
    const { results } = await this.db.prepare(
      'SELECT other.locked, ov.pattern FROM project_content_entities other '
      + 'JOIN project_content_versions ov ON ov.project_id = other.project_id AND ov.resource_id = other.resource_id AND ov.rev = other.live_rev '
      + 'WHERE other.project_id = ? AND other.kind = \'pages\' AND other.deleted = 0 AND other.live_rev IS NOT NULL '
      + 'AND other.resource_id <> ?',
    ).bind(projectId, resourceId).all<{ locked: number; pattern: string | null }>();
    return results.some((other) => Boolean(other.pattern) && (
      (other.locked === 1 && underFrozenRoute(pattern, other.pattern!))
      || routePatternsConflict(pattern, other.pattern!)
    ));
  }

  private async diagnosePublishFailure(
    authorityJson: string,
    input: IContentManifestPublishInput,
    pattern: string | null,
  ): Promise<TContentPublishResult> {
    const diagnosis = await this.guard.diagnoseEntityFailure(authorityJson, input);
    if (diagnosis.matched) return diagnosis.failure;
    if (pattern !== null && diagnosis.entity.kind === 'pages') {
      const { results } = await this.db.prepare(
        'SELECT ov.pattern FROM project_content_entities other '
        + 'JOIN project_content_versions ov ON ov.project_id = other.project_id AND ov.resource_id = other.resource_id AND ov.rev = other.live_rev '
        + 'WHERE other.project_id = ? AND other.kind = \'pages\' AND other.deleted = 0 AND other.locked = 1 '
        + 'AND other.live_rev IS NOT NULL AND other.resource_id <> ?',
      ).bind(input.projectId, input.resourceId).all<{ pattern: string | null }>();
      if (results.some((other) => Boolean(other.pattern) && underFrozenRoute(pattern, other.pattern!))) {
        return { ok: false, code: 'LOCKED' };
      }
    }
    if (input.draftId !== undefined) {
      const existingDraft = await this.db.prepare('SELECT 1 AS hit FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
        .bind(input.projectId, input.resourceId, input.draftId)
        .first<{ hit: number }>();
      if (!existingDraft) return { ok: false, code: 'NOT_FOUND' };
    }
    return { ok: false, code: 'CONFLICT' };
  }

  async publish(
    authority: IResourceAuthorityCheck,
    input: IContentManifestPublishInput,
    buildManifest: (projectId: string) => Promise<ISiteManifest>,
  ): Promise<TContentPublishResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    ContentManifestValidator.assertEntityTarget(input);
    if (!AccessPassPolicy.text(input.generation, 256)) throw new IdentityError('INVALID_REQUEST');
    ContentManifestValidator.assertOptionalEntityKinds(input.type, input.endpoint);
    ContentManifestValidator.assertBlobPair(input.blobKey, input.blobSha256);
    const pattern = ContentManifestValidator.assertPattern(input.pattern);
    if (input.draftId !== undefined) {
      ContentManifestValidator.assertDraftId(input.draftId);
      if (input.expectedDraftSeq !== undefined) ContentManifestValidator.assertPositiveInt(input.expectedDraftSeq);
    }
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);
    const title = typeof input.title === 'string' && input.title.trim().length > 0 ? input.title.trim() : null;
    const patternBlocked = pattern !== null ? await this.hasRouteConflict(input.projectId, input.resourceId, pattern) : false;
    const hasRequiredQuery = pattern !== null && parsePattern(pattern).query.some((rule) => rule.kind === 'literal');
    const basePathIfNoRequiredQuery = pattern !== null && !hasRequiredQuery ? pattern.split('?')[0] : null;

    try {
      await this.db.batch(this.buildPublishStatements({
        authorityJson, input, pattern, patternBlocked, basePathIfNoRequiredQuery, title, nowMs,
      }));
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return this.diagnosePublishFailure(authorityJson, input, pattern);
    }

    const versionRow = await this.db.prepare(
      'SELECT rev FROM project_content_versions WHERE project_id = ? AND resource_id = ? AND blob_key = ? AND created_at_ms = ? ORDER BY rev DESC LIMIT 1',
    ).bind(input.projectId, input.resourceId, input.blobKey, nowMs).first<{ rev: number }>();
    const liveRow = versionRow ?? await this.db.prepare('SELECT live_rev AS rev FROM project_content_entities WHERE project_id = ? AND resource_id = ?')
      .bind(input.projectId, input.resourceId)
      .first<{ rev: number }>();
    const manifest = await buildManifest(input.projectId);
    return {
      ok: true,
      rev: liveRow?.rev ?? 1,
      revision: manifest.revision,
      generation: manifest.generation,
      manifest,
    };
  }
}
