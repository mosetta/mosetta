import type { IResourceAuthorityCheck } from '../resources/model';
import type { IRootSourcePolicySeal } from '../identity/sqlSourcePolicies';

export type TProjectIoPermission = 'code.edit' | 'code.release' | 'services.manage' | 'services.defaults';
export interface IProjectIoCheck extends IResourceAuthorityCheck {
  readonly sourcePolicy?: IRootSourcePolicySeal & { readonly slot: 'platform' | 'content' };
}
export interface IProjectIoTarget {
  readonly projectId: string;
  readonly name: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  readonly providerGeneration: string;
}
export interface IProjectIoOperation {
  readonly id: string;
  readonly nonce: string;
  /** Private native capability secret; only its hash is persisted. */
  readonly capability: string;
  readonly target: IProjectIoTarget;
  readonly permission: TProjectIoPermission;
  readonly payloadDigest: string;
  readonly credentialKey: string;
  readonly originalProof: IProjectIoCheck['proof'];
  readonly sourcePolicy?: IProjectIoCheck['sourcePolicy'];
}
export interface IProjectIoLease {
  readonly deadlineMs: number;
  checkpoint(): void;
}
export interface IProjectIoStep {
  readonly operationId: string;
  readonly id: string;
  readonly nonce: string;
  readonly digest: string;
}
export type TReadProjectIo = () => Promise<IProjectIoCheck>;
