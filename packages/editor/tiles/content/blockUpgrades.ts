// UPDATING blocks to their newer versions: a page names each block at the version it was
// placed with, a newer one is never taken by itself — the author updates in a draft, sees the
// preview, publishes. What is outdated, how a block's settings move to its new version, and the
// hook every panel reads it through (the tree's marks, the settings' line, the toolbar's window).
import { useMemo } from 'react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/client';
import type { ITilesHolder } from '@mosetta/runtime/client';
import { compareVersions } from '@mosetta/content';
import type { ICatalogEntry, IDistributionEntry, IBlueprintNodeDoc } from '@mosetta/content';
import { listComponentsToken } from './contentCommon';
import { catalogVersions } from './catalogVersions';
import type { ICatalogVersions, IUpgrade } from './catalogVersions';
import { disconnectedOf, useDisabledDistributions } from './disconnected';
import { editorFacetRef, findCatalogEntry } from './formRoot';
import { loadModule } from './mountedTree';

/** a node of the document whose block has a newer version */
export interface IOutdatedNode {
  readonly nodeId: string;
  readonly settings: Record<string, unknown>;
  readonly upgrade: IUpgrade;
}

/**
 * The document's outdated nodes, in document order — the root included (a page's root is a block
 * too). A placed prefab names no version (it is live), a block of a disconnected distribution is
 * left out by the site and offered nothing.
 */
export function outdatedNodes(doc: IBlueprintNodeDoc | null, versions: ICatalogVersions, disabled: readonly string[] = []): IOutdatedNode[] {
  if (!doc) return [];
  const found: IOutdatedNode[] = [];
  // a tool's own blocks (the editor's page root) follow the framework the page runs on — no
  // update to offer on every page whenever the tool is released
  const tool = (reference: string) => {
    const at = versions.upgradeOf(reference);
    return at !== null && versions.distribution(at.namespace, at.toVersion)?.internal === true;
  };
  const walk = (node: IBlueprintNodeDoc) => {
    const upgrade = disconnectedOf(node.reference, disabled) || tool(node.reference) ? null : versions.upgradeOf(node.reference);
    if (upgrade) found.push({ nodeId: node.id, settings: node.settings ?? {}, upgrade });
    for (const child of node.children ?? []) walk(child);
  };
  walk(doc);
  return found;
}

/**
 * The document with its TOOLS at their latest — what the server renders and so what a
 * preview realm holds: the page names the editor's root at the version it was made with, the
 * realm runs the latest. A document with nothing to lead comes back as it is.
 */
export function withLatestTools<T extends IBlueprintNodeDoc>(doc: T, versions: ICatalogVersions): T {
  const visit = (node: IBlueprintNodeDoc): IBlueprintNodeDoc => {
    const reference = versions.leadTool(node.reference);
    const own = node as IBlueprintNodeDoc & { fallback?: unknown };
    const fallback = typeof own.fallback === 'string' ? versions.leadTool(own.fallback) : own.fallback;
    const children = node.children.map(visit);
    if (reference === node.reference && fallback === own.fallback && children.every((child, i) => child === node.children[i])) return node;
    return { ...node, reference, ...(typeof own.fallback === 'string' ? { fallback } : {}), children };
  };
  return visit(doc) as T;
}

/** what the updates window shows of one distribution: from which versions to which, and its blocks */
export interface IUpgradeGroup {
  readonly namespace: string;
  readonly title: string;
  readonly toVersion: string;
  /** the versions the page's blocks are at now, the oldest first */
  readonly fromVersions: readonly string[];
  /** each block of it the page holds, with how many */
  readonly blocks: readonly { readonly name: string; readonly count: number }[];
  /** what each version on the way says it changed */
  readonly changes: readonly { readonly version: string; readonly changes: string }[];
}

export function upgradeGroups(outdated: readonly IOutdatedNode[], versions: ICatalogVersions): IUpgradeGroup[] {
  const byNamespace = new Map<string, IOutdatedNode[]>();
  for (const node of outdated) byNamespace.set(node.upgrade.namespace, [...(byNamespace.get(node.upgrade.namespace) ?? []), node]);
  return [...byNamespace].map(([namespace, nodes]) => {
    const toVersion = versions.latest(namespace) ?? nodes[0].upgrade.toVersion;
    const fromVersions = [...new Set(nodes.map((n) => n.upgrade.fromVersion))].sort(compareVersions);
    const counts = new Map<string, number>();
    for (const node of nodes) counts.set(node.upgrade.name, (counts.get(node.upgrade.name) ?? 0) + 1);
    return {
      namespace,
      title: versions.distribution(namespace, toVersion)?.title ?? namespace,
      toVersion,
      fromVersions,
      blocks: [...counts].map(([name, count]) => ({ name, count })),
      changes: versions.changesBetween(namespace, fromVersions[0], toVersion),
    };
  });
}

interface IUpgradingFacet {
  upgrade?: (settings: Record<string, unknown>, from: string) => Record<string, unknown>;
}

interface IDefaultsFacet {
  defaultSettings?: () => Record<string, unknown>;
}

/**
 * The settings a block takes at its new version: its new defaults, under what the page had set —
 * moved through the new version's own `upgrade` when it declares one.
 */
export async function upgradedSettings(
  holder: ITilesHolder,
  node: IOutdatedNode,
  options: boolean | { readonly hasEditor: boolean; readonly base?: string },
): Promise<Record<string, unknown>> {
  const hasEditor = typeof options === 'boolean' ? options : options.hasEditor;
  const base = typeof options === 'boolean' ? undefined : options.base;
  const [component, editor] = await Promise.all([
    loadModule(holder, node.upgrade.to, base),
    hasEditor ? loadModule(holder, editorFacetRef(node.upgrade.to), base) : Promise.resolve(undefined),
  ]);
  const defaults = (component?.module as IDefaultsFacet | undefined)?.defaultSettings?.() ?? {};
  const upgrade = (editor?.module as IUpgradingFacet | undefined)?.upgrade;
  const moved = upgrade ? upgrade(node.settings, node.upgrade.fromVersion) : node.settings;
  return { ...defaults, ...moved };
}

/** the session's change for each node, settings migrated — what `upgradeNodes` takes in one step */
export async function upgradeChanges(
  holder: ITilesHolder,
  nodes: readonly IOutdatedNode[],
  components: readonly ICatalogEntry[],
): Promise<{ nodeId: string; reference: string; settings: Record<string, unknown> }[]> {
  return Promise.all(nodes.map(async (node) => {
    const entry = findCatalogEntry(components, node.upgrade.to);
    return {
      nodeId: node.nodeId,
      reference: node.upgrade.to,
      settings: await upgradedSettings(holder, node, { hasEditor: entry?.hasEditor ?? false, base: entry?.base }),
    };
  }));
}

const NO_COMPONENTS: readonly ICatalogEntry[] = [];
const NO_DISTRIBUTIONS: readonly IDistributionEntry[] = [];

/** the catalog's versions, and the document's outdated nodes against them */
export function useUpgrades(doc: IBlueprintNodeDoc | null, asking = true): {
  versions: ICatalogVersions;
  components: readonly ICatalogEntry[];
  outdated: readonly IOutdatedNode[];
} {
  // shares the picker's cache entry (same token and input) — no extra request; a specimen asks nothing
  const catalog = useServerAction({ token: listComponentsToken, input: {}, ...(asking ? {} : { start: EServerActionStart.START_MANUAL }) });
  const disabled = useDisabledDistributions();
  const components: readonly ICatalogEntry[] = catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.components : NO_COMPONENTS;
  const distributions: readonly IDistributionEntry[] = catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.distributions ?? NO_DISTRIBUTIONS : NO_DISTRIBUTIONS;
  const versions = useMemo(() => catalogVersions(components, distributions), [components, distributions]);
  const outdated = useMemo(() => outdatedNodes(doc, versions, disabled), [doc, versions, disabled]);
  return { versions, components, outdated };
}
