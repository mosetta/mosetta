import type {
  TContentKind,
  IContentMeta,
  IRootsEntry,
  ISiteManifestConfig,
  ISiteManifestIcon,
  TPrefabType,
  TRevisionStatus,
} from '@mosetta/content';
import type { IResourceOwnership } from '../model';

export type TContentManifestFailure = { readonly ok: false; readonly code: 'FORBIDDEN' }
  | { readonly ok: false; readonly code: 'CONFLICT'; readonly currentSeq?: number }
  | { readonly ok: false; readonly code: 'NOT_FOUND' }
  | { readonly ok: false; readonly code: 'EXISTS' }
  | { readonly ok: false; readonly code: 'LOCKED' };

export interface IContentHeadRecord {
  readonly projectId: string;
  readonly revision: number;
  readonly generation: string;
  readonly config: ISiteManifestConfig;
  readonly icon: ISiteManifestIcon | null;
  readonly syncedRevision: number;
  readonly manifestEtag: string | null;
  readonly updatedAtMs: number;
}

export interface IContentVersionRecord {
  readonly rev: number;
  readonly status: TRevisionStatus;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly pattern: string | null;
  readonly rootsEntry: IRootsEntry | null;
  readonly createdAtMs: number;
}

export interface IContentDraftRecord {
  readonly draftId: string;
  readonly seq: number;
  readonly baseRev: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt: string | null;
  readonly title: string | null;
  readonly pattern: string | null;
  readonly updatedAtMs: number;
}

export interface IContentPaletteOrigin {
  readonly palette: string;
  readonly version: string;
  readonly entry: string;
  readonly routeOverride?: string;
}

export interface IContentEntityRecord {
  readonly ownership: IResourceOwnership;
  readonly kind: TContentKind;
  readonly name: string;
  readonly liveRev: number | null;
  readonly nextRev: number;
  readonly locked: boolean;
  readonly paletteOrigin?: IContentPaletteOrigin;
  readonly detachedPrefabOrigin?: IContentPaletteOrigin;
  readonly type: TPrefabType | null;
  readonly endpoint: 'handler' | 'action' | null;
  readonly names: Readonly<Record<string, string>> | null;
  readonly deleted: boolean;
  readonly meta: IContentMeta;
  readonly versions: readonly IContentVersionRecord[];
  readonly drafts: readonly IContentDraftRecord[];
}

export interface IContentListItem extends Omit<IContentEntityRecord, 'versions' | 'drafts'> {
  readonly livePattern: string | null;
  readonly drafts: readonly Pick<IContentDraftRecord, 'draftId' | 'seq' | 'baseRev' | 'createdAt' | 'title' | 'pattern'>[];
}

export interface IContentSeedVersion {
  readonly rev: number;
  readonly status: TRevisionStatus;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly pattern?: string | null;
  readonly rootsEntry?: IRootsEntry | null;
  readonly createdAtMs?: number;
}

export interface IContentSeedDraft {
  readonly draftId: string;
  readonly seq: number;
  readonly baseRev?: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt?: string | null;
  readonly title?: string | null;
  readonly pattern?: string | null;
  readonly updatedAtMs?: number;
}

export interface IContentSeedEntity {
  readonly paletteOrigin?: IContentPaletteOrigin;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly scopeId: string;
  readonly kind: TContentKind;
  readonly name: string;
  readonly liveRev?: number | null;
  readonly nextRev?: number;
  readonly locked?: boolean;
  readonly type?: TPrefabType | null;
  readonly endpoint?: 'handler' | 'action' | null;
  readonly names?: Readonly<Record<string, string>> | null;
  readonly versions?: readonly IContentSeedVersion[];
  readonly drafts?: readonly IContentSeedDraft[];
}

export interface IContentSeedInitialInput {
  readonly projectId: string;
  readonly generation: string;
  readonly revision?: number;
  readonly config?: ISiteManifestConfig;
  readonly icon?: ISiteManifestIcon | null;
  readonly entities: readonly IContentSeedEntity[];
  readonly gone?: readonly string[];
  readonly nowMs?: number;
}
