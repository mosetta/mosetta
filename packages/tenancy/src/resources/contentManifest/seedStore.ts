import type { ISiteManifest } from '@mosetta/content';
import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '../../sql';
import { ContentManifestGuard } from './guard';
import { ContentManifestMappers } from './mappers';
import type { IContentSeedDraft, IContentSeedEntity, IContentSeedInitialInput, IContentSeedVersion } from './recordTypes';
import { ContentManifestValidator, MAX_SEED_ENTITIES } from './validators';

interface ISeedUniquenessTracker {
  readonly seenIds: Set<string>;
  readonly seenIncarnations: Set<string>;
  readonly seenNames: Set<string>;
}

/** Atomic initial seeding for brand-new `ready = 0` projects (`createSite`). */
export class ContentManifestSeedStore {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly guard: ContentManifestGuard,
    private readonly now: () => number,
  ) {}

  private validateAndRegisterEntity(entity: IContentSeedEntity, tracker: ISeedUniquenessTracker): void {
    ContentManifestValidator.assertEntityDescriptor(entity);
    const nameKey = `${entity.kind}\0${entity.name}`;
    if (tracker.seenIds.has(entity.resourceId)
      || tracker.seenIncarnations.has(entity.incarnation)
      || tracker.seenNames.has(nameKey)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    tracker.seenIds.add(entity.resourceId);
    tracker.seenIncarnations.add(entity.incarnation);
    tracker.seenNames.add(nameKey);
  }

  private validateVersions(versions: readonly IContentSeedVersion[]): number {
    let maxRev = 0;
    for (const version of versions) {
      ContentManifestValidator.assertPositiveInt(version.rev);
      if (version.status !== 'published' && version.status !== 'archived') {
        throw new IdentityError('INVALID_REQUEST');
      }
      ContentManifestValidator.assertBlobPair(version.blobKey, version.blobSha256);
      ContentManifestValidator.assertPattern(version.pattern);
      if (version.rev > maxRev) maxRev = version.rev;
    }
    return maxRev;
  }

  private versionStatements(params: {
    readonly projectId: string;
    readonly resourceId: string;
    readonly versions: readonly IContentSeedVersion[];
    readonly nowMs: number;
  }): ISqlStatement[] {
    const { projectId, resourceId, versions, nowMs } = params;
    const out: ISqlStatement[] = [];
    for (const version of versions) {
      const createdAtMs = version.createdAtMs ?? nowMs;
      ContentManifestValidator.assertNonNegativeInt(createdAtMs);
      out.push(
        this.db.prepare(
          'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(
          projectId,
          resourceId,
          version.rev,
          version.status,
          version.blobKey,
          version.blobSha256,
          version.pattern ?? null,
          ContentManifestMappers.serializeRootsEntry(version.rootsEntry),
          createdAtMs,
        ),
      );
    }
    return out;
  }

  private draftStatements(params: {
    readonly projectId: string;
    readonly resourceId: string;
    readonly drafts: readonly IContentSeedDraft[];
    readonly nowMs: number;
  }): ISqlStatement[] {
    const { projectId, resourceId, drafts, nowMs } = params;
    const out: ISqlStatement[] = [];
    for (const draft of drafts) {
      ContentManifestValidator.assertDraftId(draft.draftId);
      ContentManifestValidator.assertPositiveInt(draft.seq);
      if (draft.baseRev !== undefined && draft.baseRev !== null) {
        ContentManifestValidator.assertPositiveInt(draft.baseRev);
      }
      ContentManifestValidator.assertBlobPair(draft.blobKey, draft.blobSha256);
      ContentManifestValidator.assertPattern(draft.pattern);
      const updatedAtMs = draft.updatedAtMs ?? nowMs;
      ContentManifestValidator.assertNonNegativeInt(updatedAtMs);
      out.push(
        this.db.prepare(
          'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(
          projectId,
          resourceId,
          draft.draftId,
          draft.seq,
          draft.baseRev ?? null,
          draft.blobKey,
          draft.blobSha256,
          draft.createdAt ?? null,
          draft.title ?? null,
          draft.pattern ?? null,
          updatedAtMs,
        ),
      );
    }
    return out;
  }

  private entityStatements(params: {
    readonly projectId: string;
    readonly entity: IContentSeedEntity;
    readonly nowMs: number;
    readonly tracker: ISeedUniquenessTracker;
  }): ISqlStatement[] {
    const { projectId, entity, nowMs, tracker } = params;
    this.validateAndRegisterEntity(entity, tracker);
    const versions = entity.versions ?? [];
    const maxRev = this.validateVersions(versions);
    const liveRev = entity.liveRev ?? null;
    if (liveRev !== null) ContentManifestValidator.assertPositiveInt(liveRev);
    const nextRev = entity.nextRev ?? Math.max(maxRev + 1, liveRev !== null ? liveRev + 1 : 1);
    ContentManifestValidator.assertPositiveInt(nextRev);
    const namesJson = entity.names && Object.keys(entity.names).length > 0 ? JSON.stringify(entity.names) : null;

    return [
      this.db.prepare(
        'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) '
        + 'VALUES (?, ?, ?, ?, ?, ?, 1, \'live\')',
      ).bind(projectId, entity.resourceId, entity.kind, `${entity.kind}/${entity.name}`, entity.incarnation, entity.scopeId),
      this.db.prepare(
        'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, palette_origin_json, deleted) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
      ).bind(
        projectId,
        entity.resourceId,
        entity.kind,
        entity.name,
        liveRev,
        nextRev,
        entity.locked ? 1 : 0,
        entity.type ?? null,
        entity.endpoint ?? null,
        namesJson,
        entity.locked && entity.paletteOrigin ? JSON.stringify(entity.paletteOrigin) : null,
      ),
      ...this.versionStatements({ projectId, resourceId: entity.resourceId, versions, nowMs }),
      ...this.draftStatements({ projectId, resourceId: entity.resourceId, drafts: entity.drafts ?? [], nowMs }),
    ];
  }

  private collectGonePatterns(gone: readonly string[] | undefined): Set<string> {
    const uniqueGone = new Set<string>();
    for (const pattern of gone ?? []) {
      const checked = ContentManifestValidator.assertPattern(pattern);
      if (checked) uniqueGone.add(checked);
    }
    return uniqueGone;
  }

  private parseSeedHeader(input: IContentSeedInitialInput): {
    readonly entities: readonly IContentSeedEntity[];
    readonly revision: number;
    readonly nowMs: number;
    readonly configJson: string;
    readonly iconTag: string | null;
    readonly iconType: string | null;
    readonly uniqueGone: Set<string>;
  } {
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || typeof input.generation !== 'string' || input.generation.length > 256
      || !Array.isArray(input.entities) || input.entities.length > MAX_SEED_ENTITIES) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const entities: readonly IContentSeedEntity[] = input.entities;
    const revision = input.revision ?? (entities.some((one) => one.liveRev != null) ? 1 : 0);
    ContentManifestValidator.assertNonNegativeInt(revision);
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);
    const config = ContentManifestMappers.normalizeConfig(input.config ?? {});
    const icon = input.icon ?? null;
    ContentManifestValidator.assertIcon(icon);
    return {
      entities,
      revision,
      nowMs,
      configJson: JSON.stringify(config),
      iconTag: icon?.tag ?? null,
      iconType: icon?.type ?? null,
      uniqueGone: this.collectGonePatterns(input.gone),
    };
  }

  /** Atomic bootstrap seed for a brand-new `ready = 0` project (`createSite`). */
  async seedInitial(
    input: IContentSeedInitialInput,
    buildManifest: (projectId: string) => Promise<ISiteManifest>,
  ): Promise<ISiteManifest> {
    const header = this.parseSeedHeader(input);
    const tracker: ISeedUniquenessTracker = {
      seenIds: new Set<string>(),
      seenIncarnations: new Set<string>(),
      seenNames: new Set<string>(),
    };
    const statements: ISqlStatement[] = [
      this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, manifest_etag, updated_at_ms) '
        + 'SELECT ?, ?, ?, ?, ?, ?, 0, NULL, ? '
        + 'WHERE EXISTS (SELECT 1 FROM projects WHERE id = ? AND status = \'active\' AND ready = 0)',
      ).bind(
        input.projectId, header.revision, input.generation, header.configJson,
        header.iconTag, header.iconType, header.nowMs, input.projectId,
      ),
      this.guard.assertChanged(),
    ];

    for (const entity of header.entities) {
      statements.push(...this.entityStatements({ projectId: input.projectId, entity, nowMs: header.nowMs, tracker }));
    }
    for (const pattern of header.uniqueGone) {
      statements.push(
        this.db.prepare('INSERT INTO project_content_gone (project_id, pattern) VALUES (?, ?)').bind(input.projectId, pattern),
      );
    }

    try {
      await this.db.batch(statements);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return buildManifest(input.projectId);
  }
}
