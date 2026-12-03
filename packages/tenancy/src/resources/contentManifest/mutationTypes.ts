import type {
  TContentKind,
  IRootsEntry,
  ISiteManifest,
  ISiteManifestConfig,
  TPrefabType,
} from '@mosetta/content';
import type { IResourceOwnership } from '../model';
import type { TContentManifestFailure } from './recordTypes';

export interface IContentCreateInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly scopeId: string;
  readonly kind: TContentKind;
  readonly name: string;
  readonly locked?: boolean;
  readonly type?: TPrefabType | null;
  readonly endpoint?: 'handler' | 'action' | null;
  readonly initialDraft?: {
    readonly draftId: string;
    readonly blobKey: string;
    readonly blobSha256: string;
    readonly createdAt?: string | null;
    readonly title?: string | null;
    readonly pattern?: string | null;
  };
  readonly nowMs?: number;
}

export type TContentCreateResult = { readonly ok: true; readonly ownership: IResourceOwnership; readonly draftId?: string }
  | TContentManifestFailure;

export interface IContentSaveDraftInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly draftId: string;
  readonly expectedSeq: number;
  readonly baseRev?: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt?: string | null;
  readonly title?: string | null;
  readonly pattern?: string | null;
  readonly nowMs?: number;
}

export type TContentSaveDraftResult = { readonly ok: true; readonly seq: number }
  | TContentManifestFailure;

export interface IContentForkDraftInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly draftId: string;
  readonly baseRev?: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt?: string | null;
  readonly title?: string | null;
  readonly pattern?: string | null;
  readonly nowMs?: number;
}

export type TContentForkDraftResult = { readonly ok: true; readonly draftId: string; readonly seq: 1 }
  | TContentManifestFailure;

export interface IContentDiscardDraftInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly draftId: string;
}

export type TContentDiscardDraftResult = { readonly ok: true }
  | TContentManifestFailure;

export interface IContentManifestPublishInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly pattern?: string | null;
  readonly rootsEntry?: IRootsEntry | null;
  readonly generation: string;
  readonly draftId?: string;
  /** Sequence of the immutable draft data used to produce this publication. */
  readonly expectedDraftSeq?: number;
  readonly title?: string | null;
  readonly type?: TPrefabType | null;
  readonly endpoint?: 'handler' | 'action' | null;
  readonly nowMs?: number;
}

export type TContentPublishResult = {
  readonly ok: true;
  readonly rev: number;
  readonly revision: number;
  readonly generation: string;
  readonly manifest: ISiteManifest;
}
  | TContentManifestFailure;

export interface IContentDeleteEntityInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly generation: string;
  readonly nowMs?: number;
}

export type TContentDeleteEntityResult = {
  readonly ok: true;
  readonly wasLive: boolean;
  readonly revision: number;
  readonly generation: string;
  readonly manifest: ISiteManifest;
}
  | TContentManifestFailure;

export interface IContentMoveEntityInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly scopeId: string;
  readonly name?: string;
  readonly generation: string;
  readonly nowMs?: number;
}

export type TContentMoveEntityResult = {
  readonly ok: true;
  readonly accessVersion: number;
  readonly wasLive: boolean;
  readonly revision: number;
  readonly generation: string;
  readonly manifest: ISiteManifest;
}
  | TContentManifestFailure;

export interface IContentSetIconInput {
  readonly projectId: string;
  readonly tag: string;
  readonly type: string;
  readonly generation: string;
  readonly nowMs?: number;
}

export interface IContentRemoveIconInput {
  readonly projectId: string;
  readonly generation: string;
  readonly nowMs?: number;
}

export interface IContentUpdateConfigInput {
  readonly projectId: string;
  readonly config: ISiteManifestConfig;
  readonly generation: string;
  readonly nowMs?: number;
}

export interface IContentBumpGenerationInput {
  readonly projectId: string;
  readonly generation: string;
  readonly nowMs?: number;
}

export type TContentHeadMutationResult = {
  readonly ok: true;
  readonly revision: number;
  readonly generation: string;
  readonly manifest: ISiteManifest;
}
  | TContentManifestFailure;

export interface IContentPreviewLeaseAsset {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly version: string;
  readonly sha256: string;
}

export interface ICreatePreviewLeaseDirectInput {
  readonly leaseId: string;
  readonly projectId: string;
  readonly pageResourceId: string;
  readonly pageIncarnation: string;
  readonly pageAccessVersion: number;
  readonly previewToken: string;
  readonly assets: readonly IContentPreviewLeaseAsset[];
  readonly expiresAtMs: number;
}

export type TCreatePreviewLeaseDirectResult = { readonly ok: true; readonly leaseId: string }
  | TContentManifestFailure;
