import type { IProjectCatalogueWitness } from './projectCatalogue';
import type { IAccessProof, TAccessKind } from '../access/model';
import type { IOperationDefinition, IProjectAllowance } from './policy';

/** The authoritative role expansion and catalogue, preserving the original source deadline. */
export interface IProjectAuthorizationSnapshot {
  /** Private mutation sources bind the operations to their primary materialized catalogue. */
  readonly catalogue?: IProjectCatalogueWitness;
  readonly projectId: string;
  /** Revision of the primary role snapshot, unchanged across transports and caches. */
  readonly accessRevision: number;
  readonly scopeIds: readonly string[];
  readonly may: readonly IProjectAllowance[];
  readonly operations: readonly IOperationDefinition[];
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

export interface IProjectAuthorizationSource {
  /** fresh also bypasses any underlying operation-catalogue cache. */
  read(personId: string, projectId: string, fresh: boolean): Promise<IProjectAuthorizationSnapshot>;
}

export interface ICurrentProjectAccess {
  /** False means a fresh decision for this call only; intermediaries must never cache it. */
  readonly cacheable: boolean;
  readonly personId: string;
  readonly sessionId: string;
  readonly tokenId: string;
  readonly audience: string;
  readonly kind: TAccessKind;
  readonly grantId?: string;
  readonly projectId: string;
  /** Revision of the primary role snapshot, unchanged across transports and caches. */
  readonly accessRevision: number;
  readonly scopeIds: readonly string[];
  readonly may: readonly IProjectAllowance[];
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

/** Receives already verified proofs only; an HTTP boundary verifies the actual bearer itself. */
export interface ICurrentProjectAccessReader {
  read(proof: IAccessProof, projectId: string, options?: { readonly fresh?: boolean }): Promise<ICurrentProjectAccess>;
}

/** Private authority result, never added to browser/HTTP capabilities or retained RPC caches. */
export interface IProjectMutationAccess {
  readonly operations: readonly IOperationDefinition[];
  readonly current: ICurrentProjectAccess;
  readonly sourceExpiresAtMs: number;
  readonly catalogue: IProjectCatalogueWitness;
}
