// A PREFAB's own blocks on a page — PARTS. A prefab node on a page places the prefab's live tree;
// the preview expands it, each block under `<prefabNode>/<block>`. Those blocks are the prefab's,
// not the page's: they are SEEN here — selected, framed, their settings shown read-only, with the
// way to the prefab where they are changed — never edited. The open fields the prefab gives a page
// are the exception, and they are the prefab node's settings anyway.
//
// A part's settings live in the prefab's document, and so do the providers its references read
// (a layout's i18n): whatever reads a part reads it against the prefab's own tree, by its own id.
import { SingleDiToken } from '@mosetta/di';
import type { DiContainer } from '@mosetta/di';
import { PageTreeOps } from '@mosetta/content';
import type { EditingSession, IBlueprintNodeDoc } from '@mosetta/content';
import { unitOwnerOf, UNIT_ID_SEPARATOR } from '@mosetta/content/units';
import type { IPrefabTree } from './contentCommon';
import type { Workspace } from '../workbench/workspace';

export interface IPrefabPart {
  /** the prefab node on the page */
  readonly owner: IBlueprintNodeDoc;
  /** the prefab's live tree — its own document */
  readonly prefab: IPrefabTree;
  /** the block, as the prefab's document holds it (its own id) */
  readonly node: IBlueprintNodeDoc;
}

export type TPrefabTreeOf = (reference: string) => IPrefabTree | null;

/** whether an id names a prefab's block rather than a node of the page */
export const isPartId = (id: string | null | undefined): id is string => typeof id === 'string' && unitOwnerOf(id) !== null;

/** the part an id names on the page — null for the page's own node, an unknown prefab or block */
export function prefabPartOf(doc: IBlueprintNodeDoc, id: string, treeOf: TPrefabTreeOf): IPrefabPart | null {
  const ownerId = unitOwnerOf(id);
  if (ownerId === null) return null;
  const owner = PageTreeOps.findNode(doc, ownerId);
  const prefab = owner ? treeOf(owner.reference) : null;
  const node = prefab ? PageTreeOps.findNode(prefab.doc, id.slice(ownerId.length + UNIT_ID_SEPARATOR.length)) : null;
  return owner && prefab && node ? { owner, prefab, node } : null;
}

/**
 * The prefab trees the workbench knows, for code without hooks (the settings draft reads a part's
 * settings through it). Fed by whoever holds the project's prefabs (useProjectPrefabs); told
 * whenever they change.
 */
export class PrefabTrees {
  private treeOfNow: TPrefabTreeOf = () => null;

  private readonly listeners = new Set<() => void>();

  readonly treeOf: TPrefabTreeOf = (reference) => this.treeOfNow(reference);

  feed(treeOf: TPrefabTreeOf): void {
    if (treeOf === this.treeOfNow) return;
    this.treeOfNow = treeOf;
    for (const listener of [...this.listeners]) listener();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

const PREFAB_TREES_TOKEN = new SingleDiToken<PrefabTrees>('@mosetta/editor/prefab-trees');

/** one per workbench, brought into being on first use */
export function ensurePrefabTrees(di: DiContainer): PrefabTrees {
  if (!di.hasByToken(PREFAB_TREES_TOKEN)) di.registerValueOfToken(PREFAB_TREES_TOKEN, new PrefabTrees());
  return di.getByToken(PREFAB_TREES_TOKEN);
}

/** how long the prefab may take to open before the wish to select its block is dropped */
const OPEN_PATIENCE_MS = 15000;

/**
 * Where a part is changed: its prefab opens in the workbench (its live revision, or its newest
 * draft while nothing is published) — and once the prefab's document is in the canvas being
 * worked in (`working`, the hub's active session), the block is selected there.
 */
export function openInPrefab(workspace: Workspace, working: EditingSession, part: IPrefabPart): void {
  const name = part.prefab.name;
  const nodeId = part.node.id;
  workspace.open({ kind: 'prefabs', page: name });
  const arrived = (): boolean => {
    const now = working.snapshot();
    return now.kind === 'prefabs' && now.pageName === name && now.doc !== null && PageTreeOps.findNode(now.doc, nodeId) !== null;
  };
  // selected outside the session's own notification — a pick inside it would nest one in another
  const select = () => queueMicrotask(() => working.selectNode(nodeId));
  if (arrived()) {
    select();
    return;
  }
  let off = (): void => undefined;
  const timer = setTimeout(() => off(), OPEN_PATIENCE_MS);
  off = working.subscribe(() => {
    if (!arrived()) return;
    off();
    clearTimeout(timer);
    select();
  });
}
