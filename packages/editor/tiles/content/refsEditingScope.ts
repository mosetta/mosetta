// Scope-wide reference helpers: provider scope scanning, outline generation, bulk binding,
// and auto-binding of newly arrived subtrees.
import {
  canBind,
  isRefValue,
  parseRef,
  providerAddressOf,
  RefTreeResolver,
  refValue,
} from '@mosetta/runtime/client';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import type { IBindableField, IRefContext, IRefProviderDeclaration, IRefTreeNode } from '@mosetta/runtime/client';

/** one node's settings change — what EditingSession.updateNodesSettings applies as one step */
export interface ISettingsPatch {
  readonly nodeId: string;
  readonly patch: Record<string, unknown>;
}

export type TRefViews = Readonly<Record<string, unknown>>;

export interface IResolvedProvider {
  readonly node: IRefTreeNode;
  readonly provides: IRefProviderDeclaration;
  readonly name: string;
}

export interface IRefLookupHost {
  provides(reference: string): IRefProviderDeclaration | null;
  bindableFields(reference: string): readonly IBindableField[];
}

/** a node's id within its own document — an expanded prefab's nodes carry their place's id in front */
export const localNodeId = (id: string): string => id.slice(id.lastIndexOf('/') + 1);

export const refContextOf = (views: TRefViews, name: string): IRefContext => ({ view: views[name] ?? null, route: null });

export const shortBlockNameOf = (reference: string): string => parseBlueprintRef(reference)?.tile ?? reference;

/** Performs scope-level reference analysis and bulk patch planning for a document tree. */
export class RefsScopePlanner {
  constructor(private readonly host: IRefLookupHost) {}

  /** the nodes whose references named like `provider` resolve to it */
  scopeOf(doc: IRefTreeNode, provider: IRefTreeNode, name: string): IRefTreeNode[] {
    const out: IRefTreeNode[] = [];
    for (const node of RefTreeResolver.treeNodes(doc)) {
      if (node.id === provider.id) continue;
      if (RefTreeResolver.find({ root: doc, consumerId: node.id, name, declarationOf: this.host.provides })?.node.id === provider.id) out.push(node);
    }
    return out;
  }

  providerAt(doc: IRefTreeNode, providerId: string): IResolvedProvider | null {
    const node = [...RefTreeResolver.treeNodes(doc)].find((candidate) => candidate.id === providerId);
    const provides = node ? this.host.provides(node.reference) : null;
    return node && provides ? { node, provides, name: providerAddressOf(provides, node.id) } : null;
  }

  /** where a node sits, for a person: its parent's block name, or the page itself */
  whereOf(doc: IRefTreeNode, nodeId: string): string {
    for (const node of RefTreeResolver.treeNodes(doc)) {
      if (!node.children?.some((child) => child.id === nodeId)) continue;
      return node.id === doc.id ? 'page root' : `in ${shortBlockNameOf(node.reference)}`;
    }
    return nodeId === doc.id ? 'the page' : '';
  }

  /**
   * Every non-empty literal a block in `providerId`'s scope declares `bindable` — of the
   * provider's type — becomes a reference to it; the provider's own settings grow one key per field.
   */
  bindScopePatches(doc: IRefTreeNode, providerId: string, views: TRefViews): { patches: ISettingsPatch[]; bound: number } {
    const provider = this.providerAt(doc, providerId);
    const create = provider?.provides.refs.create;
    if (!provider || !create) return { patches: [], bound: 0 };
    let providerSettings = provider.node.settings ?? {};
    const patches: ISettingsPatch[] = [];
    let bound = 0;
    for (const node of this.scopeOf(doc, provider.node, provider.name)) {
      const patch: Record<string, unknown> = {};
      for (const { field, type } of this.host.bindableFields(node.reference)) {
        if (!canBind(type, provider.provides.type, false)) continue;
        const value = node.settings?.[field];
        if (typeof value !== 'string' || !value.trim()) continue;
        const created = create(providerSettings, value, refContextOf(views, provider.name), { node: localNodeId(node.id), setting: field });
        providerSettings = created.settings;
        patch[field] = refValue(provider.name, created.key);
        bound += 1;
      }
      if (Object.keys(patch).length) patches.push({ nodeId: node.id, patch });
    }
    if (bound) patches.unshift({ nodeId: providerId, patch: providerSettings });
    return { patches, bound };
  }

  /**
   * The keys of `providerId`'s values its scope references, in page order, each with what reads it
   * (`heading · text`, `button · text`).
   */
  outline(doc: IRefTreeNode, providerId: string): { key: string; role: string; nodes: string[] }[] {
    const provider = this.providerAt(doc, providerId);
    if (!provider) return [];
    const roles = new Map<string, { roles: string[]; nodes: string[] }>();
    for (const node of this.scopeOf(doc, provider.node, provider.name)) {
      const block = parseBlueprintRef(node.reference)?.tile ?? 'block';
      for (const [field, value] of Object.entries(node.settings ?? {})) {
        const parsed = isRefValue(value) ? parseRef(value.$ref) : null;
        if (parsed?.name !== provider.name) continue;
        const role = `${block} · ${field}`;
        const known = roles.get(parsed.key) ?? { roles: [], nodes: [] };
        if (!known.roles.includes(role)) known.roles.push(role);
        if (!known.nodes.includes(node.id)) known.nodes.push(node.id);
        roles.set(parsed.key, known);
      }
    }
    // the nodes that read a key — where to point the author when its words are missing somewhere
    return [...roles].map(([key, { roles: list, nodes }]) => ({ key, role: list.join(', '), nodes }));
  }

  /**
   * Auto-binds newly arrived subtrees to the nearest reachable provider whose `autoBind` flag is on.
   */
  autoBindPatches(doc: IRefTreeNode, arrived: readonly string[], views: TRefViews): ISettingsPatch[] {
    const nodes = new Map<string, IRefTreeNode>();
    for (const id of arrived) {
      const top = [...RefTreeResolver.treeNodes(doc)].find((candidate) => candidate.id === id);
      if (top) for (const node of RefTreeResolver.treeNodes(top)) nodes.set(node.id, node);
    }
    const providerSettings = new Map<string, Record<string, unknown>>();
    const patches: ISettingsPatch[] = [];
    for (const node of nodes.values()) {
      const patch = this.autoBindNode(doc, node, { views, providerSettings });
      if (patch) patches.push({ nodeId: node.id, patch });
    }
    return [...[...providerSettings].map(([nodeId, patch]) => ({ nodeId, patch })), ...patches];
  }

  private autoBindNode(
    doc: IRefTreeNode,
    node: IRefTreeNode,
    state: { readonly views: TRefViews; readonly providerSettings: Map<string, Record<string, unknown>> },
  ): Record<string, unknown> | null {
    const fields = this.host.bindableFields(node.reference);
    if (!fields.length) return null;
    // the providers this node reaches that take new blocks — nearest first, as the lookup orders them
    const keepers = RefTreeResolver.reachable({ root: doc, consumerId: node.id, declarationOf: this.host.provides })
      .filter((found) => (found.node as { autoBind?: boolean }).autoBind === true && typeof found.provides.refs.create === 'function');
    if (!keepers.length) return null;
    const patch: Record<string, unknown> = {};
    for (const { field, type } of fields) {
      const value = node.settings?.[field];
      if (typeof value !== 'string' || !value.trim()) continue;
      const keeper = keepers.find((found) => canBind(type, found.provides.type, false));
      if (!keeper) continue;
      const before = state.providerSettings.get(keeper.node.id) ?? keeper.node.settings ?? {};
      const created = keeper.provides.refs.create!(before, value, refContextOf(state.views, keeper.name), { node: localNodeId(node.id), setting: field });
      state.providerSettings.set(keeper.node.id, created.settings);
      patch[field] = refValue(keeper.name, created.key);
    }
    return Object.keys(patch).length ? patch : null;
  }

  /** Builds a key → readers lookup for all nodes in a provider's scope. */
  usedByMap(doc: IRefTreeNode, provider: IRefTreeNode, name: string): Record<string, string[]> {
    const usedBy: Record<string, string[]> = {};
    for (const reader of this.scopeOf(doc, provider, name)) {
      for (const [setting, value] of Object.entries(reader.settings ?? {})) {
        const parsed = isRefValue(value) ? parseRef(value.$ref) : null;
        if (parsed?.name !== name) continue;
        const where = `${localNodeId(reader.id)}${setting === 'text' ? '' : `.${setting}`}`;
        usedBy[parsed.key] = [...(usedBy[parsed.key] ?? []), where];
      }
    }
    return usedBy;
  }

  /** the keys of `providerId`'s values that some node in its scope references */
  usedKeys(doc: IRefTreeNode, providerId: string): string[] {
    const provider = this.providerAt(doc, providerId);
    if (!provider) return [];
    const keys = new Set<string>();
    for (const node of this.scopeOf(doc, provider.node, provider.name)) {
      for (const value of Object.values(node.settings ?? {})) {
        const parsed = isRefValue(value) ? parseRef(value.$ref) : null;
        if (parsed?.name === provider.name) keys.add(parsed.key);
      }
    }
    return [...keys];
  }
}
