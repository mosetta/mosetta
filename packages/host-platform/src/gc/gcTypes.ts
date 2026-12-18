import type { IStoreConnector } from '@mosetta/stores';
import type { IGcContentDraftRow, IGcDeletedMediaRow, IGcExpiredMediaLeaseRow, IGcExpiredMediaTicketRow } from '@mosetta/tenancy';

export const DEFAULT_GC_KEEP_REVISIONS = 10;
export const DEFAULT_GC_GRACE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_GC_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type TGcSweepCategory
  = | 'incompleteBinding'
    | 'paletteRelease'
    | 'orphanDep'
    | 'orphanSourceBlob'
    | 'orphanContentBlob'
    | 'expiredCodeDraft'
    | 'tempMedia'
    | 'orphanMedia';

export type TGcStorePlane = 'public-code' | 'private-code' | 'content' | 'media';

export interface IGcObjectInfo {
  readonly key: string;
  readonly size: number;
  readonly etag?: string;
  readonly lastModifiedMs?: number;
}

export interface IGcPlannedObjectDelete {
  readonly store: TGcStorePlane;
  readonly key: string;
  readonly size: number;
  readonly category: TGcSweepCategory;
}

export interface IGcPaletteIndexEntry {
  readonly latest?: string;
  readonly versions?: readonly string[];
}

export interface IGcReleaseManifestLike {
  readonly pkg?: string;
  readonly release?: string;
  readonly entities?: readonly {
    readonly id?: string;
    readonly dependencies?: readonly string[];
    readonly lazyDependencies?: readonly string[];
  }[];
}

export interface IGcCodeDraftRecord {
  readonly id: string;
  readonly pkg: string;
  readonly at?: string;
}

export interface IGcDraftPoolLike {
  readonly drafts?: readonly IGcCodeDraftRecord[];
  readonly generations?: Readonly<Record<string, string>>;
}

export interface IGcProjectSnapshot {
  readonly projectId: string;
  readonly subdomain: string;
  readonly isSystemProject: boolean;
  readonly hasActiveIoOperation: boolean;
  readonly nowMs: number;
  readonly keepRevisions: number;
  readonly graceWindowMs: number;
  readonly draftTtlMs: number;
  readonly publicCodeObjects: readonly IGcObjectInfo[];
  readonly privateCodeObjects: readonly IGcObjectInfo[];
  readonly contentObjects: readonly IGcObjectInfo[];
  readonly mediaPrivateObjects: readonly IGcObjectInfo[];
  readonly canSweepBindings?: boolean;
  readonly privateIndexPalettes?: Readonly<Record<string, IGcPaletteIndexEntry>>;
  readonly indexedDependencies?: readonly string[];
  readonly publicIndexPalettes: Readonly<Record<string, IGcPaletteIndexEntry>>;
  readonly releaseManifests: ReadonlyMap<string, IGcReleaseManifestLike>;
  readonly referencedPaletteVersions: ReadonlySet<string>;
  readonly referencedContentBlobKeys: ReadonlySet<string>;
  readonly reachableSourceBlobShas: ReadonlySet<string>;
  readonly draftPool: IGcDraftPoolLike | null;
  readonly activeMediaStagingKeys: ReadonlySet<string>;
  readonly savedMediaKeys: ReadonlySet<string>;
  readonly deletedMedia?: readonly IGcDeletedMediaRow[];
  readonly expiredContentDrafts: readonly IGcContentDraftRow[];
  readonly expiredMediaTickets: readonly IGcExpiredMediaTicketRow[];
  readonly expiredMediaLeases: readonly IGcExpiredMediaLeaseRow[];
}

export interface IGcCategoryCounts {
  readonly incompleteBinding: { readonly objects: number; readonly bytes: number };
  readonly paletteRelease: { readonly objects: number; readonly bytes: number };
  readonly orphanDep: { readonly objects: number; readonly bytes: number };
  readonly orphanSourceBlob: { readonly objects: number; readonly bytes: number };
  readonly orphanContentBlob: { readonly objects: number; readonly bytes: number };
  readonly expiredCodeDraft: { readonly objects: number; readonly bytes: number };
  readonly tempMedia: { readonly objects: number; readonly bytes: number };
  readonly orphanMedia: { readonly objects: number; readonly bytes: number };
}

export interface IGcProjectPlan {
  readonly projectId: string;
  readonly subdomain: string;
  readonly protectedByActiveIo: boolean;
  readonly incompleteBindings: number;
  readonly protectedByGraceWindow: number;
  readonly keptPaletteReleases: readonly string[];
  readonly prunedPaletteReleases: readonly string[];
  readonly objectDeletes: readonly IGcPlannedObjectDelete[];
  readonly deletedMedia?: readonly IGcDeletedMediaRow[];
  readonly expiredContentDrafts: readonly Pick<IGcContentDraftRow, 'projectId' | 'resourceId' | 'draftId'>[];
  readonly expiredMediaTickets: readonly Pick<IGcExpiredMediaTicketRow, 'projectId' | 'ticketDigest'>[];
  readonly expiredMediaLeases: readonly Pick<IGcExpiredMediaLeaseRow, 'projectId' | 'id'>[];
  readonly totalDeleteObjects: number;
  readonly totalDeleteBytes: number;
  readonly totalDeleteSqlRows: number;
  readonly byCategory: IGcCategoryCounts;
}

export interface IGcRunSummary {
  readonly retirements?: import('./projectPurge').IPurgeReport;
  readonly projectsScanned: number;
  readonly protectedByActiveIo: number;
  readonly incompleteBindings: number;
  readonly protectedByGraceWindow: number;
  readonly totalDeleteObjects: number;
  readonly totalDeleteBytes: number;
  readonly totalDeleteSqlRows: number;
  readonly deletedObjects: number;
  readonly deletedBytes: number;
  readonly deletedSqlRows: number;
  readonly byCategory: IGcCategoryCounts;
}

export interface IGcRunResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly generatedAt: string;
  readonly policy: {
    readonly keepRevisions: number;
    readonly graceWindowMs: number;
    readonly draftTtlMs: number;
  };
  readonly summary: IGcRunSummary;
  readonly projects: readonly IGcProjectPlan[];
}

export function clampOptionalInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/** Optional authoritative overlay for stores whose conditional objects are not visible in LIST. */
export interface IGcBindingInventory {
  merge(provider: IStoreConnector, objects: readonly IGcObjectInfo[]): readonly IGcObjectInfo[];
  deferDelete(provider: IStoreConnector, key: string): boolean;
  flush(): Promise<void>;
}
