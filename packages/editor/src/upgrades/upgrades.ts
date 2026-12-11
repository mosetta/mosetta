/**
 * @doc Mass palette upgrades and batch rollback
 *
 * Pure planning and rollback helpers shared by the Workbench UI, MCP toolsets, and CLI.
 * `planProjectUpgrade` walks page and prefab blueprints, runs versioned settings migrations,
 * validates against the target version's JSON Schema, and classifies every entity into a
 * traffic light (`green`, `yellow`, `red`). `applyUpgradeToTree` rewrites node references and
 * migrated settings cleanly, and `planBatchRollback` computes a safe rollback plan without
 * silently overwriting newer manual edits.
 */

export {
  applyUpgradeToTree,
  findUpgradableNodes,
  planProjectUpgrade,
} from './upgradePlanner';
export { planBatchRollback } from './rollbackPlanner';
export type {
  ICurrentEntityRollbackState,
  IRollbackEntityPlan,
  IRollbackPlan,
  ITargetBlockCatalogInfo,
  IUpgradableNode,
  IUpgradeBatch,
  IUpgradeBatchEntry,
  IUpgradeEntityPlan,
  IUpgradeNodePlan,
  IUpgradePlan,
  IUpgradePlanSummary,
  IUpgradeSourceEntity,
  TNodeMigrationExecutor,
  TRollbackEntityStatus,
  TUpgradeTrafficLight,
} from './upgradeTypes';
