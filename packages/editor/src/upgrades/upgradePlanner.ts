import type { IBlueprintNodeDoc } from '@mosetta/content';
import { formatBlueprintRef, parseBlueprintRef } from '@mosetta/core/naming';
import { checkSettings } from '@mosetta/settings/check';
import { DB_ROLLBACK_NOTE } from './rollbackPlanner';
import type {
  ITargetBlockCatalogInfo,
  IUpgradableNode,
  IUpgradeEntityPlan,
  IUpgradeNodePlan,
  IUpgradePlan,
  IUpgradeSourceEntity,
  TNodeMigrationExecutor,
  TUpgradeTrafficLight,
} from './upgradeTypes';

function isPopulatedValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function asSettingsRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  }
  return {};
}

function detectDroppedFields(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  appliedSteps: readonly string[],
): string[] {
  if (appliedSteps.length > 0) {
    const afterSerialized = new Set(Object.values(after).map((v) => JSON.stringify(v)));
    return Object.keys(before).filter(
      (key) => !(key in after) && isPopulatedValue(before[key]) && !afterSerialized.has(JSON.stringify(before[key])),
    );
  }
  return Object.keys(before).filter((key) => !(key in after) && isPopulatedValue(before[key]));
}

function stripUnknownSchemaFields(
  schema: Readonly<Record<string, unknown>> | null | undefined,
  candidate: Record<string, unknown>,
): { readonly cleaned: Record<string, unknown>; readonly stripped: string[] } {
  if (!schema || schema.additionalProperties !== false) return { cleaned: candidate, stripped: [] };
  const props = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
    ? schema.properties as Record<string, unknown>
    : null;
  if (!props) return { cleaned: candidate, stripped: [] };
  const cleaned: Record<string, unknown> = {};
  const stripped: string[] = [];
  for (const [key, value] of Object.entries(candidate)) {
    if (key in props) cleaned[key] = value;
    else if (isPopulatedValue(value)) stripped.push(key);
  }
  return { cleaned, stripped };
}

function makeNodePlan(
  node: IUpgradableNode,
  fields: Omit<IUpgradeNodePlan, 'nodeId' | 'block' | 'fromVersion' | 'toVersion' | 'beforeSettings'>,
): IUpgradeNodePlan {
  return {
    nodeId: node.nodeId,
    block: node.block,
    fromVersion: node.fromVersion,
    toVersion: node.toVersion,
    beforeSettings: node.settings,
    ...fields,
  };
}

/** Walks a blueprint tree and collects all nodes belonging to `palette` at a version other than `toVersion`. */
export function findUpgradableNodes(
  root: IBlueprintNodeDoc,
  palette: string,
  toVersion: string,
): IUpgradableNode[] {
  const found: IUpgradableNode[] = [];
  const visit = (node: IBlueprintNodeDoc): void => {
    const parsed = parseBlueprintRef(node.reference);
    if (parsed && parsed.pkg === palette && parsed.version !== 'live' && parsed.version !== toVersion && parsed.facet === 'component') {
      found.push({
        nodeId: node.id,
        block: parsed.tile,
        fromVersion: parsed.version,
        toVersion,
        settings: asSettingsRecord(node.settings),
      });
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return found;
}

function evaluateCandidateSettings(
  node: IUpgradableNode,
  target: ITargetBlockCatalogInfo,
  migrated: { readonly settings: Record<string, unknown>; readonly appliedSteps: readonly string[] },
): IUpgradeNodePlan {
  const merged: Record<string, unknown> = {
    ...(target.defaultSettings ? asSettingsRecord(target.defaultSettings) : {}),
    ...migrated.settings,
  };
  const directIssues = target.schema ? checkSettings(target.schema, merged) : [];
  if (directIssues.length === 0) {
    const dropped = detectDroppedFields(node.settings, merged, migrated.appliedSteps);
    const light: TUpgradeTrafficLight = migrated.appliedSteps.length > 0 || dropped.length > 0 ? 'yellow' : 'green';
    return makeNodePlan(node, {
      light,
      autoMigrated: migrated.appliedSteps.length > 0,
      appliedSteps: migrated.appliedSteps,
      droppedFields: dropped,
      issues: [],
      afterSettings: merged,
    });
  }

  if (directIssues.every((issue) => issue.kind === 'unknown') && target.schema) {
    const { cleaned, stripped } = stripUnknownSchemaFields(target.schema, merged);
    if (checkSettings(target.schema, cleaned).length === 0) {
      const dropped = [...new Set([...detectDroppedFields(node.settings, cleaned, migrated.appliedSteps), ...stripped])];
      return makeNodePlan(node, {
        light: dropped.length > 0 || migrated.appliedSteps.length > 0 ? 'yellow' : 'green',
        autoMigrated: migrated.appliedSteps.length > 0,
        appliedSteps: migrated.appliedSteps,
        droppedFields: dropped,
        issues: [],
        afterSettings: cleaned,
      });
    }
  }

  return makeNodePlan(node, {
    light: 'red',
    autoMigrated: migrated.appliedSteps.length > 0,
    appliedSteps: migrated.appliedSteps,
    droppedFields: [],
    issues: directIssues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)),
    afterSettings: merged,
  });
}

async function planSingleNode(
  node: IUpgradableNode,
  targetCatalog: ReadonlyMap<string, ITargetBlockCatalogInfo>,
  runMigration?: TNodeMigrationExecutor,
): Promise<IUpgradeNodePlan> {
  const target = targetCatalog.get(node.block);
  if (!target) {
    return makeNodePlan(node, {
      light: 'red',
      autoMigrated: false,
      appliedSteps: [],
      droppedFields: [],
      issues: [`Block "${node.block}" was removed in version ${node.toVersion}`],
      afterSettings: node.settings,
    });
  }
  let migrated = node.settings;
  let appliedSteps: readonly string[] = [];
  if (runMigration && target.hasMigrations) {
    const res = await runMigration({
      block: node.block,
      fromVersion: node.fromVersion,
      toVersion: node.toVersion,
      settings: node.settings,
    });
    if (!res.ok) {
      return makeNodePlan(node, {
        light: 'red',
        autoMigrated: false,
        appliedSteps: res.appliedSteps,
        droppedFields: [],
        issues: [`Migration step ${res.failedStep} failed: ${res.message}`],
        afterSettings: node.settings,
      });
    }
    migrated = res.settings;
    appliedSteps = res.appliedSteps;
  }
  return evaluateCandidateSettings(node, target, { settings: migrated, appliedSteps });
}

function entityLightOf(nodes: readonly IUpgradeNodePlan[], locked: boolean): TUpgradeTrafficLight {
  if (locked || nodes.some((n) => n.light === 'red')) return 'red';
  if (nodes.some((n) => n.light === 'yellow')) return 'yellow';
  return 'green';
}

function entityReasonOf(nodes: readonly IUpgradeNodePlan[], locked: boolean): string | undefined {
  if (locked) return 'Entity is locked and cannot be upgraded automatically';
  const red = nodes.find((n) => n.light === 'red');
  if (red) return red.issues[0] ?? `Block "${red.block}" cannot be upgraded`;
  const dropped = [...new Set(nodes.flatMap((n) => n.droppedFields))];
  if (dropped.length) return `Drops populated field(s): ${dropped.join(', ')}`;
  const steps = [...new Set(nodes.flatMap((n) => n.appliedSteps))];
  if (steps.length) return `Auto-migrated via step(s): ${steps.join(', ')}`;
  return undefined;
}

/**
 * Computes a deterministic, read-only project-wide mass upgrade plan with 🟢/🟡/🔴 traffic lights.
 */
export async function planProjectUpgrade(options: {
  readonly palette: string;
  readonly toVersion: string;
  readonly entities: readonly IUpgradeSourceEntity[];
  readonly targetCatalog: ReadonlyMap<string, ITargetBlockCatalogInfo>;
  readonly runMigration?: TNodeMigrationExecutor;
}): Promise<IUpgradePlan> {
  const plannedEntities: IUpgradeEntityPlan[] = [];
  for (const entity of options.entities) {
    const upgradable = findUpgradableNodes(entity.root, options.palette, options.toVersion);
    if (!upgradable.length) continue;
    const nodePlans: IUpgradeNodePlan[] = [];
    for (const node of upgradable) {
      nodePlans.push(await planSingleNode(node, options.targetCatalog, options.runMigration));
    }
    const light = entityLightOf(nodePlans, entity.locked);
    const hasDropped = nodePlans.some((n) => n.droppedFields.length > 0);
    const reason = entityReasonOf(nodePlans, entity.locked);
    plannedEntities.push({
      kind: entity.kind,
      name: entity.name,
      title: entity.title,
      liveRev: entity.liveRev,
      locked: entity.locked,
      hasDrafts: entity.hasDrafts,
      light,
      selectedByDefault: light === 'green' || (light === 'yellow' && !hasDropped),
      nodes: nodePlans,
      ...(reason ? { reason } : {}),
    });
  }

  let green = 0;
  let yellow = 0;
  let red = 0;
  let totalNodes = 0;
  for (const entity of plannedEntities) {
    totalNodes += entity.nodes.length;
    if (entity.light === 'green') green += 1;
    else if (entity.light === 'yellow') yellow += 1;
    else red += 1;
  }

  return {
    palette: options.palette,
    toVersion: options.toVersion,
    summary: { green, yellow, red, totalEntities: plannedEntities.length, totalNodes },
    entities: plannedEntities,
    notes: [
      'Default apply mode creates drafts; pass publish=true only after reviewing the plan.',
      'Live prefab references (@live) and locked entities are preserved untouched.',
      DB_ROLLBACK_NOTE,
    ],
  };
}

/** Returns a new blueprint tree with every non-red planned node updated to its target version and migrated settings. */
export function applyUpgradeToTree(
  root: IBlueprintNodeDoc,
  palette: string,
  nodePlans: readonly IUpgradeNodePlan[],
): IBlueprintNodeDoc {
  const byId = new Map<string, IUpgradeNodePlan>();
  for (const plan of nodePlans) {
    if (plan.light !== 'red') byId.set(plan.nodeId, plan);
  }
  const transform = (node: IBlueprintNodeDoc): IBlueprintNodeDoc => {
    const plan = byId.get(node.id);
    const children = node.children?.map(transform);
    if (!plan) return children ? { ...node, children } : node;
    return {
      ...node,
      reference: formatBlueprintRef({ pkg: palette, version: plan.toVersion, tile: plan.block }),
      settings: asSettingsRecord(plan.afterSettings),
      ...(children ? { children } : {}),
    };
  };
  return transform(root);
}
