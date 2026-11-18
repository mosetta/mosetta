import type { IProjectRecord } from '../model';
import type { IAccessProof } from '@mosetta/identity';
import type { IResourceAuthorityCheck } from '../resources/model';
export interface IProjectRetirementReceipt { readonly id: string; readonly projectId: string; readonly subdomain: string; readonly retiredAtMs: number; readonly repeated: boolean }
export interface IProjectRetirementRecord extends IProjectRetirementReceipt { readonly personId: string; readonly credentialKey: string; readonly originalProof: IAccessProof; readonly digest: string }
export interface IProjectRetirementIntent { readonly id: string; readonly nonce: string; readonly project: IProjectRecord; readonly credentialKey: string; readonly digest: string; readonly cabinetProjectId: string; readonly templateProjectId: string; readonly check: IResourceAuthorityCheck }
export type TProjectRetirementResult = { readonly ok: true; readonly receipt: IProjectRetirementReceipt } | { readonly ok: false; readonly code: 'BUSY' | 'CONFLICT' };
