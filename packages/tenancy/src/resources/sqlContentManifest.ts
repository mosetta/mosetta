import type { TContentKind, ISiteManifest, ISiteManifestRoute } from '@mosetta/content';
import type { ISqlDatabase, ISqlStatement } from '../sql';
import type { IResourceAuthorityCheck } from './model';
import { ContentManifestDraftStore } from './contentManifest/draftStore';
import { ContentManifestEntityLifecycleStore } from './contentManifest/entityLifecycleStore';
import { ContentManifestGuard } from './contentManifest/guard';
import type { IEntityMutationRef } from './contentManifest/guard';
import { ContentManifestHeadStore } from './contentManifest/headAndLeaseStore';
import type {
  IContentBumpGenerationInput,
  IContentCreateInput,
  IContentDeleteEntityInput,
  IContentDiscardDraftInput,
  IContentForkDraftInput,
  IContentManifestPublishInput,
  IContentMoveEntityInput,
  IContentPreviewLeaseAsset,
  IContentRemoveIconInput,
  IContentSaveDraftInput,
  IContentSetIconInput,
  IContentUpdateConfigInput,
  ICreatePreviewLeaseDirectInput,
  TContentCreateResult,
  TContentDeleteEntityResult,
  TContentDiscardDraftResult,
  TContentForkDraftResult,
  TContentHeadMutationResult,
  TContentMoveEntityResult,
  TContentPublishResult,
  TContentSaveDraftResult,
  TCreatePreviewLeaseDirectResult,
} from './contentManifest/mutationTypes';
import { ContentManifestPublishStore } from './contentManifest/publishStore';
import { ContentManifestListStore } from './contentManifest/listStore';
import { ContentManifestReadStore } from './contentManifest/readStore';
import type {
  IContentDraftRecord,
  IContentEntityRecord,
  IContentHeadRecord,
  IContentListItem,
  IContentPaletteOrigin,
  IContentSeedDraft,
  IContentSeedEntity,
  IContentSeedInitialInput,
  IContentSeedVersion,
  IContentVersionRecord,
  TContentManifestFailure,
} from './contentManifest/recordTypes';
import { ContentManifestSeedStore } from './contentManifest/seedStore';
import { ContentManifestValidator } from './contentManifest/validators';

export type {
  IContentBumpGenerationInput,
  IContentCreateInput,
  IContentDeleteEntityInput,
  IContentDiscardDraftInput,
  IContentDraftRecord,
  IContentEntityRecord,
  IContentForkDraftInput,
  IContentHeadRecord,
  IContentListItem,
  IContentPaletteOrigin,
  IContentManifestPublishInput,
  IContentMoveEntityInput,
  IContentPreviewLeaseAsset,
  IContentRemoveIconInput,
  IContentSaveDraftInput,
  IContentSeedDraft,
  IContentSeedEntity,
  IContentSeedInitialInput,
  IContentSeedVersion,
  IContentSetIconInput,
  IContentUpdateConfigInput,
  IContentVersionRecord,
  ICreatePreviewLeaseDirectInput,
  TContentCreateResult,
  TContentDeleteEntityResult,
  TContentDiscardDraftResult,
  TContentForkDraftResult,
  TContentHeadMutationResult,
  TContentManifestFailure,
  TContentMoveEntityResult,
  TContentPublishResult,
  TContentSaveDraftResult,
  TCreatePreviewLeaseDirectResult,
};

/**
 * Lock-free SQLite content control plane over immutable R2 blobs.
 * Every authorized mutation runs in one atomic `db.batch()` gated by live SQLite authority guards.
 */
export class SqlContentManifest {
  static readonly entityStatements = Object.freeze([
    ContentManifestListStore.listStatement(true), ContentManifestListStore.listStatement(false),
    ...ContentManifestReadStore.entityStatements(true), ...ContentManifestReadStore.entityStatements(false),
  ]);

  private readonly seedStore: ContentManifestSeedStore;

  private readonly draftStore: ContentManifestDraftStore;

  private readonly publishStore: ContentManifestPublishStore;

  private readonly lifecycleStore: ContentManifestEntityLifecycleStore;

  private readonly guard: ContentManifestGuard;

  private readonly headStore: ContentManifestHeadStore;

  private readonly listStore: ContentManifestListStore;

  private readonly readStore: ContentManifestReadStore;

  constructor(db: ISqlDatabase, now: () => number = Date.now) {
    const guard = new ContentManifestGuard(db);
    this.guard = guard;
    this.seedStore = new ContentManifestSeedStore(db, guard, now);
    this.draftStore = new ContentManifestDraftStore(db, guard, now);
    this.publishStore = new ContentManifestPublishStore(db, guard, now);
    this.lifecycleStore = new ContentManifestEntityLifecycleStore(db, guard, now);
    this.headStore = new ContentManifestHeadStore(db, guard, now);
    this.listStore = new ContentManifestListStore(db);
    this.readStore = new ContentManifestReadStore(db);
  }

  /** Add the same live authority check to an enclosing Root publication transaction. */
  publicationGuard(authority: IResourceAuthorityCheck, projectId: string): ISqlStatement {
    return this.guard.authorityGate(ContentManifestValidator.serializeAuthority(authority), projectId);
  }

  /** Atomic bootstrap seed for a brand-new `ready = 0` project (`createSite`). */
  seedInitial(input: IContentSeedInitialInput): Promise<ISiteManifest> {
    return this.seedStore.seedInitial(input, (projectId) => this.buildManifest(projectId));
  }

  /** Atomically create a new content entity (and optional initial draft at seq=1) with live authority checks. */
  create(authority: IResourceAuthorityCheck, input: IContentCreateInput): Promise<TContentCreateResult> {
    return this.draftStore.create(authority, input);
  }

  /** Optimistic CAS draft save (`expectedSeq === 0` creates at `seq = 1`, `>= 1` advances `seq -> seq + 1`). */
  saveDraft(authority: IResourceAuthorityCheck, input: IContentSaveDraftInput): Promise<TContentSaveDraftResult> {
    return this.draftStore.saveDraft(authority, input);
  }

  /** Create a new forked draft (`seq = 1`) on an existing unlocked live entity. */
  forkDraft(authority: IResourceAuthorityCheck, input: IContentForkDraftInput): Promise<TContentForkDraftResult> {
    return this.draftStore.forkDraft(authority, input);
  }

  /** Discard one draft on a live entity under live authority and ownership CAS guards. */
  discardDraft(authority: IResourceAuthorityCheck, input: IContentDiscardDraftInput): Promise<TContentDiscardDraftResult> {
    return this.draftStore.discardDraft(authority, input);
  }

  /** Atomically publish the next immutable revision, archive the prior live version, clear `gone`, and bump manifest revision. */
  publish(authority: IResourceAuthorityCheck, input: IContentManifestPublishInput): Promise<TContentPublishResult> {
    return this.publishStore.publish(authority, input, (projectId) => this.buildManifest(projectId));
  }

  /** Clear managed palette ownership and its edit lock in one authority-guarded update. */
  detachPalette(authority: IResourceAuthorityCheck, input: IEntityMutationRef): Promise<{ readonly ok: true } | TContentManifestFailure> {
    return this.lifecycleStore.detachPalette(authority, input);
  }

  /** Atomically tombstone an unlocked entity, delete its drafts, record `gone` if live page, and bump manifest revision if live. */
  deleteEntity(authority: IResourceAuthorityCheck, input: IContentDeleteEntityInput): Promise<TContentDeleteEntityResult> {
    return this.lifecycleStore.deleteEntity(authority, input, (projectId) => this.buildManifest(projectId));
  }

  /** Zero-copy atomic rename and/or scope move; bumps `access_version` and bumps manifest revision if live. */
  moveEntity(authority: IResourceAuthorityCheck, input: IContentMoveEntityInput): Promise<TContentMoveEntityResult> {
    return this.lifecycleStore.moveEntity(authority, input, (projectId) => this.buildManifest(projectId));
  }

  /** Atomically set the site icon metadata on the project manifest head and bump revision. */
  setIcon(authority: IResourceAuthorityCheck, input: IContentSetIconInput): Promise<TContentHeadMutationResult> {
    return this.headStore.setIcon(authority, input, (projectId) => this.buildManifest(projectId));
  }

  /** Atomically clear the site icon metadata on the project manifest head and bump revision. */
  removeIcon(authority: IResourceAuthorityCheck, input: IContentRemoveIconInput): Promise<TContentHeadMutationResult> {
    return this.headStore.removeIcon(authority, input, (projectId) => this.buildManifest(projectId));
  }

  /** Atomically update `config_json` on the project manifest head and bump revision. */
  updateConfig(authority: IResourceAuthorityCheck, input: IContentUpdateConfigInput): Promise<TContentHeadMutationResult> {
    return this.headStore.updateConfig(authority, input, (projectId) => this.buildManifest(projectId));
  }

  /** Atomically bump the site generation and manifest revision (`refreshLiveSite`). */
  bumpGeneration(authority: IResourceAuthorityCheck, input: IContentBumpGenerationInput): Promise<TContentHeadMutationResult> {
    return this.headStore.bumpGeneration(authority, input, (projectId) => this.buildManifest(projectId));
  }

  /** Monotonically record the latest revision and ETag synced to public `manifest.json` in R2. */
  markManifestSynced(projectId: string, revision: number, etag: string | null): Promise<boolean> {
    return this.headStore.markManifestSynced(projectId, revision, etag);
  }

  /** Lock-free atomic preview lease insertion gated by live authority and live page ownership tuple. */
  createPreviewLeaseDirect(
    authority: IResourceAuthorityCheck,
    input: ICreatePreviewLeaseDirectInput,
  ): Promise<TCreatePreviewLeaseDirectResult> {
    return this.headStore.createPreviewLeaseDirect(authority, input);
  }

  /** Build the complete public `ISiteManifest` from SQLite alone (zero R2 reads). */
  buildManifest(projectId: string): Promise<ISiteManifest> {
    return this.readStore.buildManifest(projectId);
  }

  /** Read the manifest head row for a project, or `null` if never initialized. */
  readHead(projectId: string): Promise<IContentHeadRecord | null> {
    return this.readStore.readHead(projectId);
  }

  /** List metadata without document locations, digests or parsed dependency trees. */
  listSummaries(projectId: string, kind?: TContentKind): Promise<readonly IContentListItem[]> {
    return this.listStore.listSummaries(projectId, kind);
  }

  /** List all live entities of a kind for a project, with ownership, meta, versions, and drafts. */
  listEntities(projectId: string, kind: TContentKind): Promise<readonly IContentEntityRecord[]> {
    return this.readStore.listEntities(projectId, kind);
  }

  /** List all live pages and prefabs for a project in one parallel batch. */
  listAllEntities(projectId: string): Promise<readonly IContentEntityRecord[]> {
    return this.readStore.listAllEntities(projectId);
  }

  /** Read one live entity by `(projectId, kind, name)` with ownership, meta, versions, and drafts. */
  readEntity(projectId: string, kind: TContentKind, name: string): Promise<IContentEntityRecord | null> {
    return this.readStore.readEntity(projectId, kind, name);
  }

  /** Read one entity by `(projectId, resourceId)` (including tombstoned/deleted records). */
  readEntityById(projectId: string, resourceId: string): Promise<IContentEntityRecord | null> {
    return this.readStore.readEntityById(projectId, resourceId);
  }

  /** Read one draft pointer by `(projectId, kind, name, draftId)` for a live entity. */
  readDraft(
    ...args: [projectId: string, kind: TContentKind, name: string, draftId: string]
  ): Promise<IContentDraftRecord | null> {
    return this.readStore.readDraft(...args);
  }

  /** Read one version pointer by `(projectId, kind, name, rev)` for a live entity. */
  readVersion(
    ...args: [projectId: string, kind: TContentKind, name: string, rev: number]
  ): Promise<IContentVersionRecord | null> {
    return this.readStore.readVersion(...args);
  }

  /** Read the sorted live page routes of a project directly from SQLite. */
  liveRoutes(projectId: string): Promise<readonly ISiteManifestRoute[]> {
    return this.readStore.liveRoutes(projectId);
  }
}
