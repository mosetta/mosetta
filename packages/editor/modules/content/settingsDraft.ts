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
  const session = editingSessionHubOf(di)?.selection ?? asking;
  const listeners = new Set<() => void>();
  let shown: IShown | null = null;
  const refs = ensureRefsEditing(di);
  // a provider's module arrived: what the form shows may resolve differently now
  refs.subscribe(() => {
    shown = null;
    for (const listener of [...listeners]) listener();
  });

  const current = () => {
    const now = session.snapshot();
    const node = now.doc && now.selectedNodeId ? findNodeDoc(now.doc, now.selectedNodeId) : null;
    return { now, node, doc: now.doc as unknown as IRefTreeNode | null };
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
      return () => {
        listeners.delete(listener);
        off();
      };
    },
    update: (patch: Record<string, unknown>) => {
      const { now, node, doc } = current();
      if (!node || !doc) return;
      session.updateNodesSettings(refs.writePatches(doc, node.id, node.settings ?? {}, patch, now.views));
    },
    binding: (field: string): IFieldBinding => {
      const { node, doc } = current();
      if (!node || !doc) return { provider: null, providers: [] };
      const value = node.settings?.[field];
      const provider = isRefValue(value) ? value.$ref.split('/')[0] : null;
      return { provider, providers: refs.reachable(doc, node.id) };
    },
    bind: (field: string, provider: string, key?: string) => {
      const { now, node, doc } = current();
      if (!node || !doc) return;
      session.updateNodesSettings(refs.bindPatches(doc, node.id, node.settings ?? {}, field, provider, now.views, key));
    },
    unbind: (field: string) => {
      const { node, doc } = current();
      if (!node || !doc) return;
      session.updateNodesSettings(refs.unbindPatches(doc, node.id, node.settings ?? {}, field));
    },
    bindScope: async () => {
      const start = current();
      if (!start.node || !start.doc) return 0;
      await refs.loadAll(start.doc);
      // the author may have picked another node — or edited this document — meanwhile
      const { now, node, doc } = current();
      if (!node || !doc || node.id !== start.node.id) return 0;
      const { patches, bound } = refs.bindScopePatches(doc, node.id, now.views);
      session.updateNodesSettings(patches);
      return bound;
    },
    usedKeys: () => {
      const { node, doc } = current();
      return node && doc ? refs.usedKeys(doc, node.id) : [];
    },
    outline: () => {
      const { node, doc } = current();
      return node && doc ? refs.outline(doc, node.id) : [];
    },
    pageMeta: () => {
      const { now } = current();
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
