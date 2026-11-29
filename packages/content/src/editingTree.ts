import { DEFAULT_SLOT, PAGE_HISTORY_LIMIT } from './model';
import type { IBlueprintNodeDoc, IPageAction, IPageDoc, IPageMeta, IPageMetaWords } from './model';

const slotOf = (node: IBlueprintNodeDoc): string => node.slot ?? DEFAULT_SLOT;

export interface IInsertAt {
  readonly slot: string;
  readonly index: number;
}

export interface IMoveNodeOptions {
  readonly doc: IPageDoc;
  readonly id: string;
  readonly parentId: string;
  readonly slot: string;
  readonly index: number;
}

/** Pure immutable tree operations on blueprint page documents. */
export class PageTreeOps {
  static findNode(root: IBlueprintNodeDoc, id: string): IBlueprintNodeDoc | null {
    if (root.id === id) return root;
    for (const child of root.children ?? []) {
      const hit = PageTreeOps.findNode(child, id);
      if (hit) return hit;
    }
    return null;
  }

  /** every id in the branch under `node`, the node itself included */
  static subtreeIds(node: IBlueprintNodeDoc): string[] {
    return [node.id, ...(node.children ?? []).flatMap((child) => PageTreeOps.subtreeIds(child))];
  }

  /** the picked nodes that START a region (their parent is not picked), in document order */
  static pickedRegionStarts(doc: IBlueprintNodeDoc, picked: readonly string[]): string[] {
    const starts: string[] = [];
    const walk = (node: IBlueprintNodeDoc, parentPicked: boolean): void => {
      const isPicked = picked.includes(node.id);
      if (isPicked && !parentPicked) starts.push(node.id);
      for (const child of node.children ?? []) walk(child, isPicked);
    };
    for (const child of doc.children ?? []) walk(child, false);
    return starts;
  }

  /** the node holding `id` among its children — null for the root itself and for unknown ids */
  static findParent(root: IBlueprintNodeDoc, id: string): IBlueprintNodeDoc | null {
    for (const child of root.children ?? []) {
      if (child.id === id) return root;
      const deeper = PageTreeOps.findParent(child, id);
      if (deeper) return deeper;
    }
    return null;
  }

  /** Extracts the picked forest for clipboard copy from a flat multi-selection. */
  static pickedForest(doc: IBlueprintNodeDoc, picked: readonly string[]): IBlueprintNodeDoc[] {
    const prune = (node: IBlueprintNodeDoc): IBlueprintNodeDoc => ({
      ...node,
      children: (node.children ?? []).filter((child) => picked.includes(child.id)).map(prune),
    });
    const roots: IBlueprintNodeDoc[] = [];
    const walk = (node: IBlueprintNodeDoc, parentPicked: boolean): void => {
      const isPicked = picked.includes(node.id);
      if (isPicked && !parentPicked) roots.push(prune(node));
      for (const child of node.children ?? []) walk(child, isPicked);
    };
    for (const child of doc.children ?? []) walk(child, false);
    return roots;
  }

  /** Computes the maximum numeric suffix of `node-<n>` ids in `doc`. */
  static maxNodeNumber(doc: IBlueprintNodeDoc): number {
    let max = 0;
    const scan = (node: IBlueprintNodeDoc): void => {
      const match = /^node-(\d+)$/.exec(node.id);
      if (match) max = Math.max(max, Number(match[1]));
      for (const child of node.children ?? []) scan(child);
    };
    scan(doc);
    return max;
  }

  /** Next `node-<n>` id not colliding with any existing id in `doc`. */
  static nextNodeId(doc: IBlueprintNodeDoc): string {
    return `node-${PageTreeOps.maxNodeNumber(doc) + 1}`;
  }

  /** Assigns fresh `node-<n>` identities to arriving blocks and strips top-level slots. */
  static renumberBlocks(doc: IBlueprintNodeDoc, blocks: readonly IBlueprintNodeDoc[]): IBlueprintNodeDoc[] {
    let max = PageTreeOps.maxNodeNumber(doc);
    const fresh = (node: IBlueprintNodeDoc, topLevel: boolean): IBlueprintNodeDoc => {
      max += 1;
      const { slot, ...rest } = node;
      return {
        ...rest,
        id: `node-${max}`,
        ...(topLevel || slot === undefined ? {} : { slot }),
        children: (node.children ?? []).map((child) => fresh(child, false)),
      };
    };
    return blocks.map((block) => fresh(block, true));
  }

  /** Replace or remove (`fn -> null`) the node with `id`; untouched subtrees keep identity. */
  static transformNode(
    node: IBlueprintNodeDoc,
    id: string,
    fn: (n: IBlueprintNodeDoc) => IBlueprintNodeDoc | null,
  ): IBlueprintNodeDoc | null {
    if (node.id === id) return fn(node);
    let changed = false;
    const children: IBlueprintNodeDoc[] = [];
    for (const child of node.children ?? []) {
      const next = PageTreeOps.transformNode(child, id, fn);
      if (next !== child) changed = true;
      if (next) children.push(next);
    }
    return changed ? { ...node, children } : node;
  }

  static mergeMeta(meta: IPageMeta, patch: Partial<IPageMeta>): IPageMeta {
    const merged: Record<string, unknown> = {};
    for (const [key, value] of Object.entries({ ...meta, ...patch })) {
      if (key === 'i18n') {
        if (value && typeof value === 'object' && Object.keys(value).length) merged[key] = value;
      } else if ((typeof value === 'string' && value !== '') || value === true) merged[key] = value;
    }
    return merged;
  }

  static mergeMetaWords(meta: IPageMeta, byLang: Readonly<Record<string, IPageMetaWords>>): IPageMeta {
    const i18n: Record<string, IPageMetaWords> = { ...meta.i18n };
    for (const [lang, patch] of Object.entries(byLang)) {
      const words: Record<string, string> = {};
      for (const [key, value] of Object.entries({ ...i18n[lang], ...patch })) {
        if ((key === 'title' || key === 'description') && typeof value === 'string' && value !== '') words[key] = value;
      }
      if (Object.keys(words).length) i18n[lang] = words;
      else delete i18n[lang];
    }
    return PageTreeOps.mergeMeta(meta, { i18n });
  }

  static withMeta(doc: IPageDoc, meta: IPageMeta): IPageDoc {
    const { meta: old, ...rest } = doc;
    void old;
    return Object.keys(meta).length ? { ...rest, meta } : rest;
  }

  static updateNodeSettings(doc: IPageDoc, id: string, patch: Record<string, unknown>): IPageDoc {
    return PageTreeOps.transformNode(doc, id, (n) => ({ ...n, settings: { ...n.settings, ...patch } })) as IPageDoc;
  }

  static insertChild(
    doc: IPageDoc,
    parentId: string,
    placement: { readonly child: IBlueprintNodeDoc; readonly at?: IInsertAt },
  ): IPageDoc {
    const { child, at } = placement;
    return PageTreeOps.transformNode(doc, parentId, (n) => {
      const children = [...(n.children ?? [])];
      if (!at) return { ...n, children: [...children, child] };
      const placed = at.slot === DEFAULT_SLOT ? child : { ...child, slot: at.slot };
      const sameSlot = children.map((c, i) => ({ c, i })).filter(({ c }) => slotOf(c) === at.slot);
      const position = sameSlot[at.index]?.i
        ?? (sameSlot.length ? sameSlot[sameSlot.length - 1].i + 1 : children.length);
      children.splice(position, 0, placed);
      return { ...n, children };
    }) as IPageDoc;
  }

  static setNodeSsr(doc: IPageDoc, id: string, ssr: boolean | undefined): IPageDoc {
    return PageTreeOps.transformNode(doc, id, (n) => {
      const next = { ...n } as IBlueprintNodeDoc & { ssr?: boolean };
      if (ssr === undefined) delete next.ssr;
      else next.ssr = ssr;
      return next;
    }) as IPageDoc;
  }

  static setNodeAutoBind(doc: IPageDoc, id: string, on: boolean): IPageDoc {
    return PageTreeOps.transformNode(doc, id, (n) => {
      const next = { ...n };
      if (on) (next as { autoBind?: boolean }).autoBind = true;
      else delete (next as { autoBind?: boolean }).autoBind;
      return next;
    }) as IPageDoc;
  }

  static removeNode(doc: IPageDoc, id: string): IPageDoc {
    if (doc.id === id) return doc;
    return PageTreeOps.transformNode(doc, id, () => null) as IPageDoc;
  }

  static moveNode({ doc, id, parentId, slot, index }: IMoveNodeOptions): IPageDoc | null {
    if (id === doc.id) return null;
    const moving = PageTreeOps.findNode(doc, id);
    const parentBefore = PageTreeOps.findNode(doc, parentId);
    if (!moving || !parentBefore) return null;
    const anchor = (parentBefore.children ?? []).filter((child) => slotOf(child) === slot)[index] ?? null;
    if (anchor?.id === id) return null;
    const without = PageTreeOps.removeNode(doc, id);
    const parentAfter = PageTreeOps.findNode(without, parentId);
    if (!parentAfter) return null;
    const siblings = (parentAfter.children ?? []).filter((child) => slotOf(child) === slot);
    const at = anchor ? siblings.findIndex((child) => child.id === anchor.id) : siblings.length;
    const { slot: _old, ...bare } = moving;
    return PageTreeOps.insertChild(without, parentId, { child: bare, at: { slot, index: at === -1 ? siblings.length : at } });
  }

  static recordAction(prev: IPageDoc, action: IPageAction, next: IPageDoc): IPageDoc {
    const { history: _prior, redo: _undone, ...before } = prev;
    const history = [...(prev.history ?? []), { action, before }].slice(-PAGE_HISTORY_LIMIT);
    const { redo: _stale, ...cleanNext } = next;
    return { ...cleanNext, history };
  }
}

/** @deprecated Use PageTreeOps.findNode(...) instead. */
export function findNodeDoc(root: IBlueprintNodeDoc, id: string): IBlueprintNodeDoc | null {
  return PageTreeOps.findNode(root, id);
}

/** @deprecated Use PageTreeOps.pickedForest(...) instead. */
export function pickedForest(doc: IBlueprintNodeDoc, picked: readonly string[]): IBlueprintNodeDoc[] {
  return PageTreeOps.pickedForest(doc, picked);
}

/** @deprecated Use PageTreeOps.renumberBlocks(...) instead. */
export function renumberBlocks(doc: IBlueprintNodeDoc, blocks: readonly IBlueprintNodeDoc[]): IBlueprintNodeDoc[] {
  return PageTreeOps.renumberBlocks(doc, blocks);
}

/** @deprecated Use PageTreeOps.updateNodeSettings(...) instead. */
export function updateNodeSettingsInDoc(doc: IPageDoc, id: string, patch: Record<string, unknown>): IPageDoc {
  return PageTreeOps.updateNodeSettings(doc, id, patch);
}

/** @deprecated Use PageTreeOps.insertChild(...) instead. */
export function insertChildInDoc(
  ...args: [doc: IPageDoc, parentId: string, child: IBlueprintNodeDoc, at?: { slot: string; index: number }]
): IPageDoc {
  const [doc, parentId, child, at] = args;
  return PageTreeOps.insertChild(doc, parentId, { child, at });
}

/** @deprecated Use PageTreeOps.setNodeSsr(...) instead. */
export function setNodeSsrInDoc(doc: IPageDoc, id: string, ssr: boolean | undefined): IPageDoc {
  return PageTreeOps.setNodeSsr(doc, id, ssr);
}

/** @deprecated Use PageTreeOps.setNodeAutoBind(...) instead. */
export function setNodeAutoBindInDoc(doc: IPageDoc, id: string, on: boolean): IPageDoc {
  return PageTreeOps.setNodeAutoBind(doc, id, on);
}

/** @deprecated Use PageTreeOps.removeNode(...) instead. */
export function removeNodeFromDoc(doc: IPageDoc, id: string): IPageDoc {
  return PageTreeOps.removeNode(doc, id);
}

/** @deprecated Use PageTreeOps.moveNode(...) instead. */
export function moveNodeInDoc(
  ...args: [doc: IPageDoc, id: string, parentId: string, slot: string, index: number]
): IPageDoc | null {
  const [doc, id, parentId, slot, index] = args;
  return PageTreeOps.moveNode({ doc, id, parentId, slot, index });
}

/** @deprecated Use PageTreeOps.recordAction(...) instead. */
export function recordAction(prev: IPageDoc, action: IPageAction, next: IPageDoc): IPageDoc {
  return PageTreeOps.recordAction(prev, action, next);
}

/** @deprecated Use PageTreeOps.nextNodeId(...) instead. */
export function nextNodeId(doc: IBlueprintNodeDoc): string {
  return PageTreeOps.nextNodeId(doc);
}
