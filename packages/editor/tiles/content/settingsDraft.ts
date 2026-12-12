// THE DRAFT the workbench exposes to hosted settings forms — registered in the WORKBENCH's own
// container under a named token; the form reads it through the parent-container door
// (PARENT_DI_TOKEN → SETTINGS_DRAFT_TOKEN). One store for the workbench's lifetime, reading
// whatever is selected when asked: selecting another node hands the same store a new subject.
import { EditingSession, editingSessionHubOf, PageTreeOps } from '@mosetta/content';
import type { IBlueprintNodeDoc, IEditingState, IPageMeta, IPageMetaWords } from '@mosetta/content';
import { DiContainer } from '@mosetta/di';
import { EDITOR_VIEWS_TOKEN, SETTINGS_DRAFT_TOKEN } from '@mosetta/react/internal';
import type { IFieldBinding, ISettingsDraftContract } from '@mosetta/react/internal';
import { isRefValue } from '@mosetta/runtime/client';
import type { IRefTreeNode } from '@mosetta/runtime/client';
import { ensurePrefabTrees, isPartId, prefabPartOf, PrefabTrees } from './prefabParts';
import { ensureRefsEditing, RefsEditing } from './refsEditing';

/** the settings of a node that has none — one object, so a snapshot never changes identity */
const NO_SETTINGS: Record<string, unknown> = {};

interface IShown {
  readonly settings: Record<string, unknown>;
  readonly doc: unknown;
  readonly views: unknown;
  readonly result: Record<string, unknown>;
}

interface ICurrentSelection {
  readonly now: IEditingState;
  readonly node: IBlueprintNodeDoc | null;
  readonly doc: IRefTreeNode | null;
  readonly part: boolean;
}

const sameValues = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
};

/**
 * Workbench-scoped settings draft store bridging hosted block forms with the active editing
 * session, provider references, and prefab trees.
 */
export class SettingsDraftStore implements ISettingsDraftContract {
  private readonly session: EditingSession;

  private readonly working: EditingSession;

  private readonly refs: RefsEditing;

  private readonly trees: PrefabTrees;

  private readonly listeners = new Set<() => void>();

  private shown: IShown | null = null;

  constructor(di: DiContainer, asking: EditingSession) {
    const hub = editingSessionHubOf(di);
    this.session = hub?.selection ?? asking;
    // a provider's chrome asks about the page in the canvas being worked in — the ACTIVE one
    this.working = hub?.active ?? asking;
    this.refs = ensureRefsEditing(di);
    this.trees = ensurePrefabTrees(di);
    // a provider's module arrived, or a prefab's tree: what the form shows may resolve differently now
    const changed = (): void => {
      this.shown = null;
      for (const listener of [...this.listeners]) listener();
    };
    this.refs.subscribe(changed);
    this.trees.subscribe(changed);
  }

  private current(): ICurrentSelection {
    const now = this.session.snapshot();
    const id = now.selectedNodeId;
    const own = now.doc && id ? PageTreeOps.findNode(now.doc, id) : null;
    const part = !own && now.doc && isPartId(id) ? prefabPartOf(now.doc, id, this.trees.treeOf) : null;
    if (part) return { now, node: part.node, doc: part.prefab.doc, part: true };
    return { now, node: own, doc: now.doc, part: false };
  }

  private scopeOf(providerId?: string): { doc: IRefTreeNode | null; id: string | null } {
    if (providerId) return { doc: this.working.snapshot().doc, id: providerId };
    const { node, doc } = this.current();
    return { doc, id: node?.id ?? null };
  }

  readonly snapshot = (): Record<string, unknown> => {
    const { now, node, doc } = this.current();
    if (!node || !doc) return NO_SETTINGS;
    const settings = node.settings ?? NO_SETTINGS;
    if (!Object.values(settings).some(isRefValue)) return settings;
    if (this.shown && this.shown.settings === settings && this.shown.doc === doc && this.shown.views === now.views) {
      return this.shown.result;
    }
    const result = this.refs.resolve(doc, node.id, settings, now.views);
    // another node's edit elsewhere must not hand the form a new object
    if (this.shown && this.shown.settings === settings && sameValues(this.shown.result, result)) {
      this.shown = { ...this.shown, doc, views: now.views };
      return this.shown.result;
    }
    this.shown = { settings, doc, views: now.views, result };
    return result;
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    const off = this.session.subscribe(listener);
    // the working canvas too: a chrome follows its page, the form its selection
    const offWorking = this.working !== this.session ? this.working.subscribe(listener) : (): void => undefined;
    return () => {
      this.listeners.delete(listener);
      off();
      offWorking();
    };
  };

  readonly update = (patch: Record<string, unknown>): void => {
    const { now, node, doc, part } = this.current();
    if (!node || !doc || part) return;
    this.session.updateNodesSettings(this.refs.writePatches(doc, node.id, node.settings ?? {}, patch, now.views));
  };

  readonly binding = (field: string): IFieldBinding => {
    const { node, doc } = this.current();
    if (!node || !doc) return { provider: null, providers: [] };
    const value = node.settings?.[field];
    const provider = isRefValue(value) ? value.$ref.split('/')[0] : null;
    return { provider, providers: this.refs.reachable(doc, node.id, field) };
  };

  readonly bind = (field: string, provider: string, key?: string): void => {
    const { now, node, doc, part } = this.current();
    if (!node || !doc || part) return;
    this.session.updateNodesSettings(this.refs.bindPatches(doc, node.id, node.settings ?? {}, field, provider, now.views, key));
  };

  readonly unbind = (field: string): void => {
    const { node, doc, part } = this.current();
    if (!node || !doc || part) return;
    this.session.updateNodesSettings(this.refs.unbindPatches(doc, node.id, node.settings ?? {}, field));
  };

  readonly bindScope = async (): Promise<number> => {
    const start = this.current();
    if (!start.node || !start.doc || start.part) return 0;
    await this.refs.loadAll(start.doc);
    // the author may have picked another node — or edited this document — meanwhile
    const { now, node, doc } = this.current();
    if (!node || !doc || node.id !== start.node.id) return 0;
    const { patches, bound } = this.refs.bindScopePatches(doc, node.id, now.views);
    this.session.updateNodesSettings(patches);
    return bound;
  };

  readonly usedKeys = (providerId?: string): string[] => {
    const { doc, id } = this.scopeOf(providerId);
    return id && doc ? this.refs.usedKeys(doc, id) : [];
  };

  readonly outline = (providerId?: string): { key: string; role: string; nodes: string[] }[] => {
    const { doc, id } = this.scopeOf(providerId);
    return id && doc ? this.refs.outline(doc, id) : [];
  };

  readonly hover = (nodeId: string | null): void => this.session.hoverNode(nodeId);

  readonly pageMeta = (providerId?: string): IPageMeta | null => {
    const now = providerId ? this.working.snapshot() : this.current().now;
    // a prefab says nothing about itself — it has no meta to translate
    return now.kind === 'pages' ? now.doc?.meta ?? {} : null;
  };

  readonly setPageMetaWords = (byLang: Readonly<Record<string, IPageMetaWords>>): void => {
    if (this.current().now.kind === 'pages') this.session.setPageMetaWords(byLang);
  };

  readonly node = (): string | null => this.current().node?.id ?? null;
}

/** Registers the workbench's SettingsDraftStore on first use. */
export function ensureSettingsDraft(di: DiContainer, asking: EditingSession): void {
  if (di.hasByToken(SETTINGS_DRAFT_TOKEN)) return;
  di.registerValueOfToken(SETTINGS_DRAFT_TOKEN, new SettingsDraftStore(di, asking));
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
