import type { TContentKind } from '@mosetta/content';
import { ServerActionToken } from '@mosetta/server-action/core';
import type {
  IRollbackEntityPlan,
  IRollbackPlan,
  IUpgradeBatch,
  IUpgradePlan,
} from '../../src/upgrades/upgrades';
import type { TContentActionResult } from './contentCommon';

export interface IPlanUpgradeInput {
  readonly palette: string;
  readonly toVersion?: string;
  readonly kinds?: readonly TContentKind[];
}

export interface IApplyUpgradeEntityRef {
  readonly kind: TContentKind;
  readonly name: string;
}

export interface IApplyUpgradeInput {
  readonly palette: string;
  readonly toVersion?: string;
  readonly entities?: readonly IApplyUpgradeEntityRef[];
  readonly includeYellow?: boolean;
  readonly publish?: boolean;
}

export interface IListUpgradeBatchesInput {
  readonly palette?: string;
  readonly limit?: number;
}

export interface IRollbackUpgradeInput {
  readonly batchId: string;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

export interface IRollbackUpgradeResult {
  readonly dryRun: boolean;
  readonly plan: IRollbackPlan;
  readonly restored: readonly IRollbackEntityPlan[];
  readonly skipped: readonly IRollbackEntityPlan[];
  readonly failed: readonly { readonly kind: TContentKind; readonly name: string; readonly error: string }[];
}

export const planPaletteUpgradeToken = new ServerActionToken<
  IPlanUpgradeInput,
  TContentActionResult<{ readonly plan: IUpgradePlan }>
>({ actionName: 'planPaletteUpgrade', serverModuleName: 'content' });

export const applyPaletteUpgradeToken = new ServerActionToken<
  IApplyUpgradeInput,
  TContentActionResult<{ readonly batch: IUpgradeBatch; readonly plan: IUpgradePlan }>
>({ actionName: 'applyPaletteUpgrade', serverModuleName: 'content', invalidates: ['pages'] });

export const listUpgradeBatchesToken = new ServerActionToken<
  IListUpgradeBatchesInput,
  TContentActionResult<{ readonly batches: readonly IUpgradeBatch[] }>
>({ actionName: 'listUpgradeBatches', serverModuleName: 'content' });

export const rollbackUpgradeBatchToken = new ServerActionToken<
  IRollbackUpgradeInput,
  TContentActionResult<IRollbackUpgradeResult>
>({ actionName: 'rollbackUpgradeBatch', serverModuleName: 'content', invalidates: ['pages'] });
