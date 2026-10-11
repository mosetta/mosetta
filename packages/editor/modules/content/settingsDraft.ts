// THE DRAFT the workbench exposes to hosted settings forms — registered in the WORKBENCH's own
// container under a named token; the form reads it through the parent-container door
// (PARENT_DI_TOKEN → SETTINGS_DRAFT_TOKEN). One store for the workbench's lifetime, reading
// whatever is selected when asked: selecting another node hands the same store a new subject.
//
// REFERENCES: the form sees VALUES. A setting bound to a provider (`{ "$ref": "i18n/k3" }`) is
// shown as the provider hands it out in the author's current view, and an edit of it goes to the
// provider's settings (refsEditing.ts) — one undoable step either way. A snapshot keeps its
// identity while nothing it shows changed, as the store contract requires.
import { DiContainer } from '@mosetta/di';
import { editingSessionHubOf, EditingSession, findNodeDoc } from '@mosetta/content';
import type { IPageMetaWords } from '@mosetta/content';
import { isRefValue } from '@mosetta/runtime/client';
import type { IRefTreeNode } from '@mosetta/runtime/client';
import { EDITOR_VIEWS_TOKEN, SETTINGS_DRAFT_TOKEN } from '@mosetta/react';
import type { IFieldBinding } from '@mosetta/react';
import { ensureRefsEditing } from './refsEditing';
import { ensurePrefabTrees, isPartId, prefabPartOf } from './prefabParts';

/** the settings of a node that has none — one object, so a snapshot never changes identity */
const NO_SETTINGS: Record<string, unknown> = {};

interface IShown {
  readonly settings: Record<string, unknown>;
  readonly doc: unknown;
  readonly views: unknown;
  readonly result: Record<string, unknown>;
}

const sameValues = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
};

/**
 * Brought into being on first use, like the session — it belongs to the WORKBENCH, not to the
 * host that happened to ask first. So it follows the hub's SELECTION facade — the session where
 * the last pick happened — never the asking canvas's own session: with two canvases (a duplicate
 * opens a second one), a draft bound to the first would show the first canvas's selection in the
 * second one's popover and write the second one's edits into the first.
 */
export function ensureSettingsDraft(di: DiContainer, asking: EditingSession): void {
  if (di.hasByToken(SETTINGS_DRAFT_TOKEN)) return;
  const hub = editingSessionHubOf(di);
  const session = hub?.selection ?? asking;
  // a provider's chrome asks about the page in the canvas being worked in — the ACTIVE one; the
  // last pick may live in another canvas, with another page
  const working = hub?.active ?? asking;
  const listeners = new Set<() => void>();
  let shown: IShown | null = null;
  const refs = ensureRefsEditing(di);
  const trees = ensurePrefabTrees(di);
  // a provider's module arrived, or a prefab's tree: what the form shows may resolve differently now
  const changed = () => {
    shown = null;
    for (const listener of [...listeners]) listener();
  };
  refs.subscribe(changed);
  trees.subscribe(changed);

  /**
   * The node the draft is about, in the document it lives in. A PREFAB's block selected on a page
   * (prefabParts.ts) lives in the prefab's own document — its settings and the providers its
   * references read are there — and is shown, never written (`part`).
   */
  const current = () => {
    const now = session.snapshot();
    const id = now.selectedNodeId;
    const own = now.doc && id ? findNodeDoc(now.doc, id) : null;
    const part = !own && now.doc && isPartId(id) ? prefabPartOf(now.doc, id, trees.treeOf) : null;
    if (part) return { now, node: part.node, doc: part.prefab.doc as unknown as IRefTreeNode, part: true };
    return { now, node: own, doc: now.doc as unknown as IRefTreeNode | null, part: false };
  };
  // the document a scope question is about: the selected node's, or — a provider named — the
  // working canvas's, with the provider's id
  const scopeOf = (providerId?: string): { doc: IRefTreeNode | null; id: string | null } => {
    if (providerId) return { doc: working.snapshot().doc, id: providerId };
    const { node, doc } = current();
    return { doc, id: node?.id ?? null };
  };

  di.registerValueOfToken(SETTINGS_DRAFT_TOKEN, {
    snapshot: () => {
      const { now, node, doc } = current();
      if (!node || !doc) return NO_SETTINGS;
      const settings = node.settings ?? NO_SETTINGS;
      if (!Object.values(settings).some(isRefValue)) return settings;
      if (shown && shown.settings === settings && shown.doc === doc && shown.views === now.views) return shown.result;
      const result = refs.resolve(doc, node.id, settings, now.views);
      // another node's edit elsewhere must not hand the form a new object
      if (shown && shown.settings === settings && sameValues(shown.result, result)) {
        shown = { ...shown, doc, views: now.views };
        return shown.result;
      }
      shown = { settings, doc, views: now.views, result };
      return result;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      const off = session.subscribe(listener);
      // the working canvas too: a chrome follows its page, the form its selection
      const offWorking = working !== session ? working.subscribe(listener) : () => undefined;
      return () => {
        listeners.delete(listener);
        off();
        offWorking();
      };
    },
    update: (patch: Record<string, unknown>) => {
      const { now, node, doc, part } = current();
      if (!node || !doc || part) return;
      session.updateNodesSettings(refs.writePatches(doc, node.id, node.settings ?? {}, patch, now.views));
    },
    binding: (field: string): IFieldBinding => {
      const { node, doc } = current();
      if (!node || !doc) return { provider: null, providers: [] };
      const value = node.settings?.[field];
      const provider = isRefValue(value) ? value.$ref.split('/')[0] : null;
      return { provider, providers: refs.reachable(doc, node.id, field) };
    },
    bind: (field: string, provider: string, key?: string) => {
      const { now, node, doc, part } = current();
      if (!node || !doc || part) return;
      session.updateNodesSettings(refs.bindPatches(doc, node.id, node.settings ?? {}, field, provider, now.views, key));
    },
    unbind: (field: string) => {
      const { node, doc, part } = current();
      if (!node || !doc || part) return;
      session.updateNodesSettings(refs.unbindPatches(doc, node.id, node.settings ?? {}, field));
    },
    bindScope: async () => {
      const start = current();
      if (!start.node || !start.doc || start.part) return 0;
      await refs.loadAll(start.doc);
      // the author may have picked another node — or edited this document — meanwhile
      const { now, node, doc } = current();
      if (!node || !doc || node.id !== start.node.id) return 0;
      const { patches, bound } = refs.bindScopePatches(doc, node.id, now.views);
      session.updateNodesSettings(patches);
      return bound;
    },
    // the provider asked about: the node selected — or another named (a provider's chrome)
    usedKeys: (providerId?: string) => {
      const { doc, id } = scopeOf(providerId);
      return id && doc ? refs.usedKeys(doc, id) : [];
    },
    outline: (providerId?: string) => {
      const { doc, id } = scopeOf(providerId);
      return id && doc ? refs.outline(doc, id) : [];
    },
    hover: (nodeId: string | null) => session.hoverNode(nodeId),
    pageMeta: (providerId?: string) => {
      const now = providerId ? working.snapshot() : current().now;
      // a prefab says nothing about itself — it has no meta to translate
      return now.kind === 'pages' ? now.doc?.meta ?? {} : null;
    },
    setPageMetaWords: (byLang: Readonly<Record<string, IPageMetaWords>>) => {
      if (current().now.kind === 'pages') session.setPageMetaWords(byLang);
    },
    node: () => current().node?.id ?? null,
  });
}

/**
 * The provider views, workbench-wide: a provider's chrome in the canvas corner sets them (i18n:
 * the language being edited), forms read references through them, canvases preview them.
 */
export function ensureEditorViews(di: DiContainer, session: EditingSession): void {
  if (di.hasByToken(EDITOR_VIEWS_TOKEN)) return;
  const hub = editingSessionHubOf(di);
  di.registerValueOfToken(EDITOR_VIEWS_TOKEN, hub
    ? { snapshot: hub.viewsSnapshot, subscribe: hub.subscribeViews, set: (name: string, view: unknown) => hub.setView(name, view) }
    : {
      snapshot: () => session.snapshot().views,
      subscribe: session.subscribe,
      set: (name: string, view: unknown) => session.setView(name, view),
    });
}
