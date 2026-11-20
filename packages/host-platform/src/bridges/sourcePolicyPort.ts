import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { PersonalMemoryReleases, IPersonalMemoryAdmission } from './personalMemory';

export type TRootSourceSlot = 'personal' | 'platform' | 'content';
export interface IRootSourcePolicySeal { readonly deploymentId: string; readonly revision: number; readonly pinId: string }
/** Root-created native data, never HTTP forwarding metadata or a module claim. */
export interface IRootSourceAdmission {
  readonly slot: TRootSourceSlot;
  readonly seal: IRootSourcePolicySeal;
  readonly admission: IPersonalMemoryAdmission;
}
export interface IRootSourcePolicyPort {
  bind(target: IExecutionTarget, slot: TRootSourceSlot): Promise<IRootSourceAdmission | null>;
  check(bound: IRootSourceAdmission): Promise<PersonalMemoryReleases>;
}
