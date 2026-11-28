import type {
  ContentKind,
  IContentMeta,
  IRootsEntry,
  ISiteManifestConfig,
  ISiteManifestIcon,
  PrefabType,
  RevisionStatus,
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
  readonly status: RevisionStatus;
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

export interface IContentEntityRecord {
  readonly ownership: IResourceOwnership;
  readonly kind: ContentKind;
  readonly name: string;
  readonly liveRev: number | null;
  readonly nextRev: number;
  readonly locked: boolean;
  readonly type: PrefabType | null;
  readonly endpoint: 'handler' | 'action' | null;
  readonly names: Readonly<Record<string, string>> | null;
  readonly deleted: boolean;
  readonly meta: IContentMeta;
  readonly versions: readonly IContentVersionRecord[];
  readonly drafts: readonly IContentDraftRecord[];
}

export interface IContentSeedVersion {
  readonly rev: number;
  readonly status: RevisionStatus;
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
  readonly resourceId: string;
  readonly incarnation: string;
  readonly scopeId: string;
  readonly kind: ContentKind;
  readonly name: string;
  readonly liveRev?: number | null;
  readonly nextRev?: number;
  readonly locked?: boolean;
  readonly type?: PrefabType | null;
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
