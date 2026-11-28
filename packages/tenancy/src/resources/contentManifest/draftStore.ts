import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '../../sql';
import type { IResourceAuthorityCheck, IResourceOwnership } from '../model';
import { ContentManifestGuard } from './guard';
import type {
  IContentCreateInput,
  IContentDiscardDraftInput,
  IContentForkDraftInput,
  IContentSaveDraftInput,
  TContentCreateResult,
  TContentDiscardDraftResult,
  TContentForkDraftResult,
  TContentSaveDraftResult,
} from './mutationTypes';
import { ContentManifestValidator } from './validators';

/** Entity creation and optimistic CAS draft lifecycle operations. */
export class ContentManifestDraftStore {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly guard: ContentManifestGuard,
    private readonly now: () => number,
  ) {}

  private buildCreateStatements(authorityJson: string, input: IContentCreateInput, nowMs: number): ISqlStatement[] {
    const lookupKey = `${input.kind}/${input.name}`;
    const statements: ISqlStatement[] = [
      this.guard.authorityGate(authorityJson, input.projectId),
      this.db.prepare(
        'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) '
        + 'SELECT ?, ?, ?, ?, ?, ?, 1, \'live\' '
        + 'WHERE EXISTS (SELECT 1 FROM project_scopes WHERE project_id = ? AND id = ?) '
        + 'AND NOT EXISTS (SELECT 1 FROM resource_ownership WHERE project_id = ? AND kind = ? AND lookup_key = ? AND state = \'live\') '
        + 'AND NOT EXISTS (SELECT 1 FROM project_content_entities WHERE project_id = ? AND kind = ? AND name = ? AND deleted = 0)',
      ).bind(
        input.projectId, input.resourceId, input.kind, lookupKey, input.incarnation, input.scopeId,
        input.projectId, input.scopeId,
        input.projectId, input.kind, lookupKey,
        input.projectId, input.kind, input.name,
      ),
      this.guard.assertChanged(),
      this.db.prepare(
        'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted) '
        + 'VALUES (?, ?, ?, ?, NULL, 1, ?, ?, ?, NULL, 0)',
      ).bind(
        input.projectId, input.resourceId, input.kind, input.name,
        input.locked ? 1 : 0, input.type ?? null, input.endpoint ?? null,
      ),
    ];
    const draft = input.initialDraft;
    if (draft) {
      statements.push(
        this.db.prepare(
          'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
          + 'VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?)',
        ).bind(
          input.projectId, input.resourceId, draft.draftId, draft.blobKey, draft.blobSha256,
          draft.createdAt ?? null, draft.title ?? null, draft.pattern ?? null, nowMs,
        ),
      );
    }
    return statements;
  }

  private async diagnoseCreateFailure(authorityJson: string, input: IContentCreateInput): Promise<TContentCreateResult> {
    if (!(await this.guard.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
    const scope = await this.db.prepare('SELECT 1 AS ok FROM project_scopes WHERE project_id = ? AND id = ?')
      .bind(input.projectId, input.scopeId)
      .first<{ ok: number }>();
    if (!scope) return { ok: false, code: 'NOT_FOUND' };
    const lookupKey = `${input.kind}/${input.name}`;
    const existing = await this.db.prepare(
      'SELECT 1 AS hit FROM resource_ownership WHERE project_id = ? AND ((kind = ? AND lookup_key = ? AND state = \'live\') OR resource_id = ? OR incarnation = ?) '
      + 'UNION ALL SELECT 1 AS hit FROM project_content_entities WHERE project_id = ? AND kind = ? AND name = ? AND deleted = 0 LIMIT 1',
    ).bind(
      input.projectId, input.kind, lookupKey, input.resourceId, input.incarnation,
      input.projectId, input.kind, input.name,
    ).first<{ hit: number }>();
    return existing ? { ok: false, code: 'EXISTS' } : { ok: false, code: 'CONFLICT' };
  }

  async create(authority: IResourceAuthorityCheck, input: IContentCreateInput): Promise<TContentCreateResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    if (!input || !AccessPassPolicy.text(input.projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    ContentManifestValidator.assertEntityDescriptor(input);
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);
    const draft = input.initialDraft;
    if (draft) {
      ContentManifestValidator.assertDraftId(draft.draftId);
      ContentManifestValidator.assertBlobPair(draft.blobKey, draft.blobSha256);
      ContentManifestValidator.assertPattern(draft.pattern);
    }

    try {
      await this.db.batch(this.buildCreateStatements(authorityJson, input, nowMs));
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return this.diagnoseCreateFailure(authorityJson, input);
    }

    const ownership: IResourceOwnership = {
      projectId: input.projectId,
      resourceId: input.resourceId,
      kind: input.kind,
      lookupKey: `${input.kind}/${input.name}`,
      incarnation: input.incarnation,
      scopeId: input.scopeId,
      accessVersion: 1,
      state: 'live',
    };
    return draft ? { ok: true, ownership, draftId: draft.draftId } : { ok: true, ownership };
  }

  private buildSaveDraftWriteStatement(input: IContentSaveDraftInput, nowMs: number): ISqlStatement {
    if (input.expectedSeq === 0) {
      return this.guard.insertDraftStatement({
        projectId: input.projectId,
        resourceId: input.resourceId,
        incarnation: input.incarnation,
        accessVersion: input.accessVersion,
        draftId: input.draftId,
        baseRev: input.baseRev ?? null,
        blobKey: input.blobKey,
        blobSha256: input.blobSha256,
        createdAt: input.createdAt ?? null,
        title: input.title ?? null,
        pattern: input.pattern ?? null,
        nowMs,
      });
    }
    return this.db.prepare(
      'UPDATE project_content_drafts '
      + 'SET seq = seq + 1, blob_key = ?, blob_sha256 = ?, '
      + 'title = CASE WHEN ? THEN ? ELSE title END, '
      + 'pattern = CASE WHEN ? THEN ? ELSE pattern END, '
      + 'updated_at_ms = ? '
      + 'WHERE project_id = ? AND resource_id = ? AND draft_id = ? AND seq = ? '
      + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
      + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
      + 'WHERE r.project_id = project_content_drafts.project_id AND r.resource_id = project_content_drafts.resource_id '
      + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
      + 'AND e.deleted = 0 AND e.locked = 0)',
    ).bind(
      input.blobKey, input.blobSha256,
      input.title !== undefined ? 1 : 0, input.title ?? null,
      input.pattern !== undefined ? 1 : 0, input.pattern ?? null,
      nowMs, input.projectId, input.resourceId, input.draftId, input.expectedSeq,
      input.incarnation, input.accessVersion,
    );
  }

  async saveDraft(authority: IResourceAuthorityCheck, input: IContentSaveDraftInput): Promise<TContentSaveDraftResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    ContentManifestValidator.assertEntityTarget(input);
    ContentManifestValidator.assertDraftId(input.draftId);
    ContentManifestValidator.assertNonNegativeInt(input.expectedSeq);
    if (input.baseRev !== undefined && input.baseRev !== null) ContentManifestValidator.assertPositiveInt(input.baseRev);
    ContentManifestValidator.assertBlobPair(input.blobKey, input.blobSha256);
    ContentManifestValidator.assertPattern(input.pattern);
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);

    try {
      await this.db.batch([
        this.guard.authorityGate(authorityJson, input.projectId),
        this.buildSaveDraftWriteStatement(input, nowMs),
        this.guard.assertChanged(),
      ]);
      return { ok: true, seq: input.expectedSeq + 1 };
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const diagnosis = await this.guard.diagnoseEntityFailure(authorityJson, input);
      if (diagnosis.matched) return diagnosis.failure;
      const existing = await this.db.prepare('SELECT seq FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
        .bind(input.projectId, input.resourceId, input.draftId)
        .first<{ seq: number }>();
      return { ok: false, code: 'CONFLICT', currentSeq: existing?.seq ?? 0 };
    }
  }

  async forkDraft(authority: IResourceAuthorityCheck, input: IContentForkDraftInput): Promise<TContentForkDraftResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    ContentManifestValidator.assertEntityTarget(input);
    ContentManifestValidator.assertDraftId(input.draftId);
    if (input.baseRev !== undefined && input.baseRev !== null) ContentManifestValidator.assertPositiveInt(input.baseRev);
    ContentManifestValidator.assertBlobPair(input.blobKey, input.blobSha256);
    ContentManifestValidator.assertPattern(input.pattern);
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);

    try {
      await this.db.batch([
        this.guard.authorityGate(authorityJson, input.projectId),
        this.guard.insertDraftStatement({
          projectId: input.projectId,
          resourceId: input.resourceId,
          incarnation: input.incarnation,
          accessVersion: input.accessVersion,
          draftId: input.draftId,
          baseRev: input.baseRev ?? null,
          blobKey: input.blobKey,
          blobSha256: input.blobSha256,
          createdAt: input.createdAt ?? null,
          title: input.title ?? null,
          pattern: input.pattern ?? null,
          nowMs,
        }),
        this.guard.assertChanged(),
      ]);
      return { ok: true, draftId: input.draftId, seq: 1 };
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const diagnosis = await this.guard.diagnoseEntityFailure(authorityJson, input, false);
      if (diagnosis.matched) return diagnosis.failure;
      const existing = await this.db.prepare('SELECT 1 AS hit FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
        .bind(input.projectId, input.resourceId, input.draftId)
        .first<{ hit: number }>();
      return existing ? { ok: false, code: 'EXISTS' } : { ok: false, code: 'CONFLICT' };
    }
  }

  async discardDraft(authority: IResourceAuthorityCheck, input: IContentDiscardDraftInput): Promise<TContentDiscardDraftResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    ContentManifestValidator.assertEntityTarget(input);
    ContentManifestValidator.assertDraftId(input.draftId);

    try {
      await this.db.batch([
        this.guard.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'DELETE FROM project_content_drafts '
          + 'WHERE project_id = ? AND resource_id = ? AND draft_id = ? '
          + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
          + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
          + 'WHERE r.project_id = project_content_drafts.project_id AND r.resource_id = project_content_drafts.resource_id '
          + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
          + 'AND e.deleted = 0 AND e.locked = 0)',
        ).bind(input.projectId, input.resourceId, input.draftId, input.incarnation, input.accessVersion),
        this.guard.assertChanged(),
      ]);
      return { ok: true };
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const diagnosis = await this.guard.diagnoseEntityFailure(authorityJson, input);
      return diagnosis.matched ? diagnosis.failure : { ok: false, code: 'NOT_FOUND' };
    }
  }
}
