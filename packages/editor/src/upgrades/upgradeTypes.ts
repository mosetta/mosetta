import type { IBlueprintNodeDoc, TContentKind } from '@mosetta/content';
import type { TMigrationRunResult } from '@mosetta/settings/check';

/** Traffic-light classification of a block or entity upgrade. */
export type TUpgradeTrafficLight = 'green' | 'yellow' | 'red';

/** Target tile metadata needed to plan an upgrade to `toVersion`. */
export interface ITargetBlockCatalogInfo {
  readonly block: string;
  readonly version: string;
  readonly schema?: Readonly<Record<string, unknown>> | null;
  readonly defaultSettings?: Readonly<Record<string, unknown>> | null;
  readonly hasMigrations?: boolean;
  readonly migrationVersions?: readonly string[];
}

/** One upgradable node discovered in a page or prefab blueprint tree. */
export interface IUpgradableNode {
  readonly nodeId: string;
  readonly block: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly settings: Record<string, unknown>;
}

/** Planned upgrade outcome for a single block node. */
export interface IUpgradeNodePlan {
  readonly nodeId: string;
  readonly block: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly light: TUpgradeTrafficLight;
  readonly autoMigrated: boolean;
  readonly appliedSteps: readonly string[];
  readonly droppedFields: readonly string[];
  readonly issues: readonly string[];
  readonly beforeSettings: Record<string, unknown>;
  readonly afterSettings: Record<string, unknown>;
}

/** Planned upgrade outcome for one page or prefab entity. */
export interface IUpgradeEntityPlan {
  readonly kind: TContentKind;
  readonly name: string;
  readonly title: string;
  readonly liveRev: number | null;
  readonly locked: boolean;
  readonly hasDrafts: boolean;
  readonly light: TUpgradeTrafficLight;
  readonly selectedByDefault: boolean;
  readonly nodes: readonly IUpgradeNodePlan[];
  readonly reason?: string;
}

/** Aggregate counters for an upgrade plan. */
export interface IUpgradePlanSummary {
  readonly green: number;
  readonly yellow: number;
  readonly red: number;
  readonly totalEntities: number;
  readonly totalNodes: number;
}

/** Full project-wide mass upgrade dry-run plan. */
export interface IUpgradePlan {
  readonly managed?: number;
  readonly palette: string;
  readonly toVersion: string;
  readonly summary: IUpgradePlanSummary;
  readonly entities: readonly IUpgradeEntityPlan[];
  readonly notes: readonly string[];
}

/** Input entity fed into the pure upgrade planner. */
export interface IUpgradeSourceEntity {
  readonly kind: TContentKind;
  readonly name: string;
  readonly title: string;
  readonly liveRev: number | null;
  readonly locked: boolean;
  readonly hasDrafts: boolean;
  readonly root: IBlueprintNodeDoc;
}

/** Callback that runs versioned settings migrations for one block node. */
export type TNodeMigrationExecutor = (input: {
  readonly block: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly settings: Record<string, unknown>;
}) => Promise<TMigrationRunResult> | TMigrationRunResult;

/** Persisted snapshot of one entity touched by a mass upgrade batch. */
export interface IUpgradeBatchEntry {
  readonly kind: TContentKind;
  readonly name: string;
  readonly prevLiveRev: number | null;
  readonly newLiveRev: number | null;
  readonly draftId: string | null;
  readonly status: 'applied' | 'skipped' | 'failed';
  readonly light: TUpgradeTrafficLight;
  readonly nodeCount: number;
  readonly error?: string;
}

/** Persisted mass upgrade batch record for history and batch rollback. */
export interface IUpgradeBatch {
  readonly batchId: string;
  readonly palette: string;
  readonly toVersion: string;
  readonly mode: 'draft' | 'publish';
  readonly createdBy: string | null;
  readonly createdAtMs: number;
  readonly rolledBackAtMs: number | null;
  readonly summary: {
    readonly applied: number;
    readonly skipped: number;
    readonly failed: number;
  };
  readonly entries: readonly IUpgradeBatchEntry[];
}

/** Current live/draft state of an entity checked before rolling back a batch. */
export interface ICurrentEntityRollbackState {
  readonly kind: TContentKind;
  readonly name: string;
  readonly exists: boolean;
  readonly currentLiveRev: number | null;
  readonly draftSeq: number | null;
}

/** Classification of one entity in a batch rollback dry-run plan. */
export type TRollbackEntityStatus = 'ready' | 'modified_since_upgrade' | 'already_restored' | 'missing';

/** Per-entity entry in a batch rollback dry-run or execution report. */
export interface IRollbackEntityPlan {
  readonly kind: TContentKind;
  readonly name: string;
  readonly prevLiveRev: number | null;
  readonly currentLiveRev: number | null;
  readonly draftId: string | null;
  readonly status: TRollbackEntityStatus;
  readonly reason: string;
}

/** Dry-run rollback plan for an upgrade batch. */
export interface IRollbackPlan {
  readonly batchId: string;
  readonly palette: string;
  readonly toVersion: string;
  readonly mode: 'draft' | 'publish';
  readonly entities: readonly IRollbackEntityPlan[];
  readonly readyCount: number;
  readonly modifiedCount: number;
  readonly notes: readonly string[];
}
