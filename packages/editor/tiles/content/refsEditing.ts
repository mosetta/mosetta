// REFERENCES, the editor's half. A form edits VALUES; this turns its edits into document changes
// when a field is a reference: the value is read through the provider's adapter, a write goes to
// the provider node's settings, binding a field points it at a provider's key (an existing one
// picked, or a fresh one holding the field's text). ONE instance per workbench (ensureRefsEditing).
import { unitOf } from '@mosetta/content/units';
import { SingleDiToken } from '@mosetta/di';
import type { DiContainer } from '@mosetta/di';
import { bindableFields, canBind, isRefValue, parseRef, RefTreeResolver, refValue, resolveRefs, TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import type { IBindableField, IFoundProvider, IRefEntry, IRefProviderDeclaration, IRefTreeNode, IRefValue, ITilesHolder, TBindableDeclaration } from '@mosetta/runtime/client';
import { localNodeId, refContextOf, RefsScopePlanner } from './refsEditingScope';
import type { ISettingsPatch, TRefViews } from './refsEditingScope';

export type { ISettingsPatch } from './refsEditingScope';

/** what a component module may declare about references */
interface IReferenceDeclarations {
  readonly provides?: IRefProviderDeclaration;
  readonly bindable?: TBindableDeclaration;
  /** its editor facet has a standing control for the canvas (see IComponentSide.editorChrome) */
  readonly editorChrome?: boolean;
}

/** a provider as a field's picker shows it */
export interface IRefOption {
  /** how the reference addresses it: the role (`i18n`), or the instance (`#prices`) */
  readonly name: string;
  readonly nodeId: string;
  /** where it sits, in words the author recognizes */
  readonly where: string;
  readonly entries: readonly IRefEntry[];
  /** it can keep a NEW value — the field's current text becomes one of its keys */
  readonly canCreate: boolean;
  /** key → the nodes in its scope that read it (`hero-title`, `hero-image.alt`) */
  readonly usedBy: Readonly<Record<string, readonly string[]>>;
}

// a live unit (a layout, a distribution's prefab) is a reference to a tree, not a component module
const isUnit = (reference: string): boolean => unitOf(reference) !== null;

/**
 * Resolves, reads, writes, binds, and unbinds provider references in the visual editor while
 * caching loaded component module declarations for the workbench.
 */
export class RefsEditing {
  private readonly pending = new Set<string>();

  private readonly failed = new Set<string>();

  private readonly listeners = new Set<() => void>();

  private readonly bases = new Map<string, string>();

  private readonly scope: RefsScopePlanner;

  constructor(private readonly holder: ITilesHolder | null) {
    this.scope = new RefsScopePlanner({
      provides: (reference) => this.provides(reference),
      bindableFields: (reference) => this.bindableFields(reference),
    });
  }

  /** Registers catalog provider bases so secondary-host tiles resolve without probing the primary host. */
  registerBases(entries: readonly { readonly id: string; readonly base?: string }[]): void {
    for (const entry of entries) {
      if (!entry.base) continue;
      this.bases.set(entry.id, entry.base);
      const ref = entry.id.endsWith('/component') ? entry.id.slice(0, -'/component'.length) : entry.id;
      this.bases.set(ref, entry.base);
    }
  }

  /** told when a module this realm was loading arrived — whatever was resolved may now differ */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * What a component module declares, when it is loaded in this realm; a module not loaded yet
   * starts loading and answers nothing until then (subscribers are told when to ask again).
   */
  declarations(reference: string): IReferenceDeclarations | null {
    if (!this.holder || isUnit(reference) || this.failed.has(reference)) return null;
    let loaded: { module?: unknown; error?: unknown } | undefined;
    try {
      loaded = this.holder.getModule(reference);
    } catch {
      // fallback: module is not yet registered in the tile holder; kick off async load below
      loaded = undefined;
    }
    if (loaded?.module) return loaded.module;
    if (loaded?.error) return null;
    if (this.holder.loadModule && !this.pending.has(reference)) {
      this.pending.add(reference);
      void this.holder.loadModule(reference, this.bases.get(reference))
        .then((module) => {
          if (module?.error) this.failed.add(reference);
        }, () => {
          this.failed.add(reference);
        })
        .finally(() => {
          this.pending.delete(reference);
          for (const listener of [...this.listeners]) listener();
        });
    }
    return null;
  }

  /** the settings a block declares may be references */
  bindable(reference: string): readonly string[] {
    return this.bindableFields(reference).map(({ field }) => field);
  }

  /** …each with the type of what it holds (null: declared without one) */
  bindableFields(reference: string): readonly IBindableField[] {
    return bindableFields(this.declarations(reference)?.bindable);
  }

  /** the type a field of a block holds — null when undeclared, or not a bindable field at all */
  private typeOf(reference: string, field: string): IBindableField['type'] {
    return this.bindableFields(reference).find((entry) => entry.field === field)?.type ?? null;
  }

  /** every component module of the tree loaded — what a scope-wide operation must wait for */
  async loadAll(doc: IRefTreeNode): Promise<void> {
    const references = new Set<string>();
    for (const node of RefTreeResolver.treeNodes(doc)) {
      if (!isUnit(node.reference)) references.add(node.reference);
    }
    await Promise.all([...references].map(async (reference) => {
      if (this.declarations(reference) || !this.holder?.loadModule) return;
      await this.holder.loadModule(reference, this.bases.get(reference)).catch(() => undefined);
    }));
  }

  private readonly provides = (reference: string): IRefProviderDeclaration | null => this.declarations(reference)?.provides ?? null;

  read(...[doc, nodeId, ref, views]: [doc: IRefTreeNode, nodeId: string, ref: IRefValue, views: TRefViews]): unknown {
    const parsed = parseRef(ref.$ref);
    if (!parsed) return undefined;
    const found = RefTreeResolver.find({ root: doc, consumerId: nodeId, name: parsed.name, declarationOf: this.provides });
    if (!found) return undefined;
    try {
      return found.provides.refs.read(found.node.settings ?? {}, parsed.key, refContextOf(views, parsed.name));
    } catch {
      // fallback: a provider adapter throwing on incomplete draft settings resolves as empty
      return undefined;
    }
  }

  /** the node's settings with every reference read — what a form shows */
  resolve(...[doc, nodeId, settings, views]: [doc: IRefTreeNode, nodeId: string, settings: Record<string, unknown>, views: TRefViews]): Record<string, unknown> {
    return resolveRefs(settings, (ref) => this.read(doc, nodeId, ref, views));
  }

  /**
   * A form's patch as document changes: literal fields change the node itself, a field bound to
   * a provider changes the provider's settings through its adapter. A bound field whose provider
   * is gone becomes a literal — the author's words are never dropped.
   */
  writePatches(...[doc, nodeId, settings, patch, views]: [doc: IRefTreeNode, nodeId: string, settings: Record<string, unknown>, patch: Record<string, unknown>, views: TRefViews]): ISettingsPatch[] {
    const own: Record<string, unknown> = {};
    const providers = new Map<string, { node: IRefTreeNode; settings: Record<string, unknown> }>();
    for (const [field, value] of Object.entries(patch)) {
      const current = settings[field];
      const parsed = isRefValue(current) ? parseRef(current.$ref) : null;
      const found = parsed ? RefTreeResolver.find({ root: doc, consumerId: nodeId, name: parsed.name, declarationOf: this.provides }) : null;
      if (!parsed || !found) {
        own[field] = value;
        continue;
      }
      const held = providers.get(found.node.id) ?? { node: found.node, settings: found.node.settings ?? {} };
      held.settings = found.provides.refs.write(held.settings, parsed.key, value, refContextOf(views, parsed.name));
      providers.set(found.node.id, held);
    }
    return [
      ...(Object.keys(own).length ? [{ nodeId, patch: own }] : []),
      ...[...providers.values()].map(({ node, settings: next }) => ({ nodeId: node.id, patch: next })),
    ];
  }

  private candidates(doc: IRefTreeNode, nodeId: string, field?: string): IFoundProvider[] {
    const all = [
      ...RefTreeResolver.reachable({ root: doc, consumerId: nodeId, declarationOf: this.provides }),
      ...RefTreeResolver.instances({ root: doc, consumerId: nodeId, declarationOf: this.provides }),
    ];
    if (field === undefined) return all;
    const node = [...RefTreeResolver.treeNodes(doc)].find((candidate) => candidate.id === nodeId);
    const fieldType = node ? this.typeOf(node.reference, field) : null;
    return all.filter((found) => canBind(fieldType, found.provides.type, true));
  }

  /** the providers a node can point at, by address — for `field`, the ones of its type */
  reachable(doc: IRefTreeNode, nodeId: string, field?: string): string[] {
    return this.candidates(doc, nodeId, field).map((found) => found.name);
  }

  /** what a field's picker offers: every reachable provider of the field's type, with the values it hands out */
  options(...[doc, nodeId, views, field]: [doc: IRefTreeNode, nodeId: string, views: TRefViews, field?: string]): IRefOption[] {
    return this.candidates(doc, nodeId, field).map((found) => {
      let entries: readonly IRefEntry[] = [];
      try {
        entries = found.provides.refs.list?.(found.node.settings ?? {}, refContextOf(views, found.name)) ?? [];
      } catch {
        // fallback: a provider adapter throwing during list offers no entries in the picker
        entries = [];
      }
      return {
        name: found.name,
        nodeId: found.node.id,
        where: this.scope.whereOf(doc, found.node.id),
        entries,
        canCreate: typeof found.provides.refs.create === 'function',
        usedBy: this.scope.usedByMap(doc, found.node, found.name),
      };
    });
  }

  /**
   * `field` becomes a reference to `name`: to `key` when one was picked, otherwise to a fresh key
   * holding the value the field holds now (a provider that cannot keep new values answers nothing).
   */
  bindPatches(...[doc, nodeId, settings, field, name, views, key]: [doc: IRefTreeNode, nodeId: string, settings: Record<string, unknown>, field: string, name: string, views: TRefViews, key?: string]): ISettingsPatch[] {
    const found = RefTreeResolver.find({ root: doc, consumerId: nodeId, name, declarationOf: this.provides });
    if (!found) return [];
    if (key !== undefined) return [{ nodeId, patch: { [field]: refValue(name, key) } }];
    const create = found.provides.refs.create;
    if (!create) return [];
    // re-binding a field that already points somewhere starts from the text it SHOWS
    const current = isRefValue(settings[field]) ? this.read(doc, nodeId, settings[field], {}) : settings[field];
    const created = create(found.node.settings ?? {}, current, refContextOf(views, name), { node: localNodeId(nodeId), setting: field });
    return [
      { nodeId: found.node.id, patch: created.settings },
      { nodeId, patch: { [field]: refValue(name, created.key) } },
    ];
  }

  /** `field` becomes a literal again, holding what it shows in the original (no view) */
  unbindPatches(...[doc, nodeId, settings, field]: [doc: IRefTreeNode, nodeId: string, settings: Record<string, unknown>, field: string]): ISettingsPatch[] {
    const current = settings[field];
    if (!isRefValue(current)) return [];
    return [{ nodeId, patch: { [field]: this.read(doc, nodeId, current, {}) ?? '' } }];
  }

  /** the provider node a bound field reads from — what the picker's "show" points at */
  providerOf(doc: IRefTreeNode, nodeId: string, value: unknown): string | null {
    const parsed = isRefValue(value) ? parseRef(value.$ref) : null;
    return parsed ? RefTreeResolver.find({ root: doc, consumerId: nodeId, name: parsed.name, declarationOf: this.provides })?.node.id ?? null : null;
  }

  bindScopePatches(doc: IRefTreeNode, providerId: string, views: TRefViews): { patches: ISettingsPatch[]; bound: number } {
    return this.scope.bindScopePatches(doc, providerId, views);
  }

  outline(doc: IRefTreeNode, providerId: string): { key: string; role: string; nodes: string[] }[] {
    return this.scope.outline(doc, providerId);
  }

  autoBindPatches(doc: IRefTreeNode, arrived: readonly string[], views: TRefViews): ISettingsPatch[] {
    return this.scope.autoBindPatches(doc, arrived, views);
  }

  /** whether a node provides references that can keep new values — what may take new blocks under its wing */
  canKeep(reference: string): { readonly type: IBindableField['type'] } | null {
    const provides = this.provides(reference);
    return provides && typeof provides.refs.create === 'function' ? { type: provides.type ?? null } : null;
  }

  usedKeys(doc: IRefTreeNode, providerId: string): string[] {
    return this.scope.usedKeys(doc, providerId);
  }
}

const REFS_EDITING_TOKEN = new SingleDiToken<RefsEditing>('@mosetta/editor/refs-editing');

/** the workbench's one reference editor — the modules it loaded are shared by every host */
export function ensureRefsEditing(di: DiContainer): RefsEditing {
  if (!di.hasByToken(REFS_EDITING_TOKEN)) {
    di.registerValueOfToken(REFS_EDITING_TOKEN, new RefsEditing(di.hasByToken(TILES_HOLDER_TOKEN) ? di.getByToken(TILES_HOLDER_TOKEN) : null));
  }
  return di.getByToken(REFS_EDITING_TOKEN);
}
