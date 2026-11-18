import type { IAccessProof, IProjectCatalogueWitness } from '@mosetta/identity';

export type TResourceOperation = 'save' | 'publish' | 'delete' | 'move' | 'metadata';
export interface IResourceOwnership {
  readonly projectId: string;
  readonly resourceId: string;
  readonly kind: string;
  readonly lookupKey: string;
  readonly incarnation: string;
  readonly scopeId: string | null;
  readonly accessVersion: number;
  readonly state: 'live' | 'tombstone';
  readonly activeOperationId: string | null;
}
export interface IResourceSeed extends Omit<IResourceOwnership, 'state' | 'activeOperationId' | 'scopeId'> {
  readonly scopeId: string;
}
export interface IResourceMutationIntent {
  readonly operationId: string;
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly operation: TResourceOperation;
  readonly payloadDigest: string;
  readonly recovery: { readonly payload: string; readonly stagingRef?: never } | { readonly stagingRef: string; readonly payload?: never };
  readonly move?: { readonly lookupKey: string; readonly scopeId: string };
}
export interface IResourceAuthorityChallenge {
  readonly intent: IResourceMutationIntent;
  /** Loaded by the backend, never accepted from the requesting isolate. */
  readonly ownership: IResourceOwnership;
}
/** Privileged Root adapter output, not a wire representation or a caller-supplied proof. */
export interface IResourceSourcePolicy {
  readonly slot: 'personal' | 'platform' | 'content';
  readonly deploymentId: string; readonly revision: number; readonly pinId: string;
}
export interface IResourceAuthorityCheck {
  readonly sourcePolicy?: IResourceSourcePolicy;
  readonly catalogue: IProjectCatalogueWitness;
  readonly proof: IAccessProof;
  readonly accessRevision: number;
  readonly checkedAtMs: number;
  readonly decisionDeadlineMs: number;
  /** Original catalogue/source deadline; existing zero-TTL current alone cannot provide this. */
  readonly sourceDeadlineMs: number;
  readonly cacheable: boolean;
  readonly ceilingDigest: string;
}
/** Must verify the fixed original credential and authorize this exact operation/scopes freshly. */
export type TReadFreshResourceAuthority = (challenge: IResourceAuthorityChallenge, options: { readonly fresh: true }) => Promise<IResourceAuthorityCheck>;
export interface IResourceMutation {
  readonly operationId: string;
  /** Private executor metadata. Neither this nonce nor the operation record is a palette API. */
  readonly nonce: string;
  readonly intent: IResourceMutationIntent;
  readonly authority: IResourceAuthorityCheck;
  readonly state: 'reserved' | 'uncertain' | 'completed' | 'cancelled';
  readonly createdAtMs: number;
  readonly result: { readonly applied: boolean } | null;
  readonly recoveryEvidence: string | null;
}
export type TResourceReserveResult = { readonly ok: true; readonly mutation: IResourceMutation; readonly repeated: boolean }
  | { readonly ok: false; readonly code: 'CONFLICT' };

export interface IResourceContentPlanSeal {
  readonly commandDigest: string;
  readonly planDigest: string;
  readonly stagingRef: string;
  readonly stageRequestDigest: string;
  readonly steps: readonly { readonly method: 'put' | 'delete'; readonly key: string; readonly bodyDigest: string | null; readonly requestDigest: string }[];
}
