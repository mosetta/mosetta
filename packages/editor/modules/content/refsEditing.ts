// REFERENCES, the editor's half. A form edits VALUES; this turns its edits into document changes
// when a field is a reference: the value is read through the provider's adapter, a write goes to
// the provider node's settings, binding a field turns a literal into a fresh key of the provider.
// Plain logic over the session's document and the modules loaded in this realm — the provider's
// adapter is the same code the page runs, loaded here like the palette loads a specimen.
import {
  findRefProvider,
  isRefValue,
  parseRef,
  reachableRefProviders,
  refValue,
  resolveRefs,
  treeNodes,
} from '@distrojs/runtime/client';
import type { IModulesHolder, IRefContext, IRefProviderDeclaration, IRefTreeNode, IRefValue } from '@distrojs/runtime/client';

/** what a component module may declare about references */
interface IReferenceDeclarations {
  readonly provides?: IRefProviderDeclaration;
  readonly bindable?: readonly string[];
}

/** one node's settings change — what EditingSession.updateNodesSettings applies as one step */
export interface ISettingsPatch {
  readonly nodeId: string;
  readonly patch: Record<string, unknown>;
}

type TViews = Readonly<Record<string, unknown>>;

// a layout embedded into a page is a reference to content, not a component module
const UNIT_REFERENCE_RE = /^_ns_pages_t_unit_n_/;

const ctxOf = (views: TViews, name: string): IRefContext => ({ view: views[name] ?? null, route: null });

export class RefsEditing {
  private readonly pending = new Set<string>();

  private readonly failed = new Set<string>();

  constructor(
    private readonly holder: IModulesHolder | null,
    /** told when a module this realm was loading arrived — whatever was resolved may now differ */
    private readonly onLoaded: () => void,
  ) {}

  /**
   * What a component module declares, when it is loaded in this realm; a module not loaded yet
   * starts loading and answers nothing until then (onLoaded tells when to ask again).
   */
  declarations(reference: string): IReferenceDeclarations | null {
    if (!this.holder || UNIT_REFERENCE_RE.test(reference) || this.failed.has(reference)) return null;
    let loaded: { module?: unknown; error?: unknown } | undefined;
    try {
      loaded = this.holder.getModule(reference);
    } catch {
      loaded = undefined;
    }
    if (loaded?.module) return loaded.module;
    if (loaded?.error) return null;
    if (this.holder.loadModule && !this.pending.has(reference)) {
      this.pending.add(reference);
      void this.holder.loadModule(reference)
        .then((module) => {
          if (module?.error) this.failed.add(reference);
        }, () => {
          this.failed.add(reference);
        })
        .finally(() => {
          this.pending.delete(reference);
          this.onLoaded();
        });
    }
    return null;
  }

  /** every component module of the tree loaded — what a scope-wide operation must wait for */
  async loadAll(doc: IRefTreeNode): Promise<void> {
    const references = new Set<string>();
    for (const node of treeNodes(doc)) {
      if (!UNIT_REFERENCE_RE.test(node.reference)) references.add(node.reference);
    }
    await Promise.all([...references].map(async (reference) => {
      if (this.declarations(reference) || !this.holder?.loadModule) return;
      await this.holder.loadModule(reference).catch(() => undefined);
    }));
  }

  private readonly provides = (reference: string): IRefProviderDeclaration | null => this.declarations(reference)?.provides ?? null;

  read(doc: IRefTreeNode, nodeId: string, ref: IRefValue, views: TViews): unknown {
    const parsed = parseRef(ref.$ref);
    if (!parsed) return undefined;
    const found = findRefProvider(doc, nodeId, parsed.name, this.provides);
    if (!found) return undefined;
    try {
      return found.provides.refs.read(found.node.settings ?? {}, parsed.key, ctxOf(views, parsed.name));
    } catch {
      return undefined;
    }
  }

  /** the node's settings with every reference read — what a form shows */
  resolve(doc: IRefTreeNode, nodeId: string, settings: Record<string, unknown>, views: TViews): Record<string, unknown> {
    return resolveRefs(settings, (ref) => this.read(doc, nodeId, ref, views));
  }

  /**
   * A form's patch as document changes: literal fields change the node itself, a field bound to
   * a provider changes the provider's settings through its adapter. A bound field whose provider
   * is gone becomes a literal — the author's words are never dropped.
   */
  writePatches(doc: IRefTreeNode, nodeId: string, settings: Record<string, unknown>, patch: Record<string, unknown>, views: TViews): ISettingsPatch[] {
    const own: Record<string, unknown> = {};
    const providers = new Map<string, { node: IRefTreeNode; settings: Record<string, unknown> }>();
    for (const [field, value] of Object.entries(patch)) {
      const current = settings[field];
      const parsed = isRefValue(current) ? parseRef(current.$ref) : null;
      const found = parsed ? findRefProvider(doc, nodeId, parsed.name, this.provides) : null;
      if (!parsed || !found) {
        own[field] = value;
        continue;
      }
      const held = providers.get(found.node.id) ?? { node: found.node, settings: found.node.settings ?? {} };
      held.settings = found.provides.refs.write(held.settings, parsed.key, value, ctxOf(views, parsed.name));
      providers.set(found.node.id, held);
    }
    return [
      ...(Object.keys(own).length ? [{ nodeId, patch: own }] : []),
      ...[...providers.values()].map(({ node, settings: next }) => ({ nodeId: node.id, patch: next })),
    ];
  }

  /** the providers a node can reach, by name, nearest first */
  reachable(doc: IRefTreeNode, nodeId: string): string[] {
    return reachableRefProviders(doc, nodeId, this.provides).map((found) => found.provides.name);
  }

  /** `field` becomes a reference to a fresh key of `name`, holding the value it holds now */
  bindPatches(doc: IRefTreeNode, nodeId: string, settings: Record<string, unknown>, field: string, name: string, views: TViews): ISettingsPatch[] {
    const found = findRefProvider(doc, nodeId, name, this.provides);
    if (!found || isRefValue(settings[field])) return [];
    const { settings: next, key } = found.provides.refs.create(found.node.settings ?? {}, settings[field], ctxOf(views, name));
    return [
      { nodeId: found.node.id, patch: next },
      { nodeId, patch: { [field]: refValue(name, key) } },
    ];
  }

  /** `field` becomes a literal again, holding what it shows in the original (no view) */
  unbindPatches(doc: IRefTreeNode, nodeId: string, settings: Record<string, unknown>, field: string): ISettingsPatch[] {
    const current = settings[field];
    if (!isRefValue(current)) return [];
    return [{ nodeId, patch: { [field]: this.read(doc, nodeId, current, {}) ?? '' } }];
  }

  /** the nodes whose references named like `provider` resolve to it */
  private scopeOf(doc: IRefTreeNode, provider: IRefTreeNode, name: string): IRefTreeNode[] {
    const out: IRefTreeNode[] = [];
    for (const node of treeNodes(doc)) {
      if (node.id === provider.id) continue;
      if (findRefProvider(doc, node.id, name, this.provides)?.node.id === provider.id) out.push(node);
    }
    return out;
  }

  /**
   * Every non-empty literal a block in `providerId`'s scope declares `bindable` becomes a
   * reference to it — the provider's own settings grow one key per field. Modules must be loaded
   * (loadAll) for the declarations to be known.
   */
  bindScopePatches(doc: IRefTreeNode, providerId: string, views: TViews): { patches: ISettingsPatch[]; bound: number } {
    const providerNode = [...treeNodes(doc)].find((node) => node.id === providerId);
    const provides = providerNode ? this.provides(providerNode.reference) : null;
    if (!providerNode || !provides) return { patches: [], bound: 0 };
    let providerSettings = providerNode.settings ?? {};
    const patches: ISettingsPatch[] = [];
    let bound = 0;
    for (const node of this.scopeOf(doc, providerNode, provides.name)) {
      const fields = this.declarations(node.reference)?.bindable ?? [];
      const patch: Record<string, unknown> = {};
      for (const field of fields) {
        const value = node.settings?.[field];
        if (typeof value !== 'string' || !value.trim()) continue;
        const created = provides.refs.create(providerSettings, value, ctxOf(views, provides.name));
        providerSettings = created.settings;
        patch[field] = refValue(provides.name, created.key);
        bound += 1;
      }
      if (Object.keys(patch).length) patches.push({ nodeId: node.id, patch });
    }
    if (bound) patches.unshift({ nodeId: providerId, patch: providerSettings });
    return { patches, bound };
  }

  /** the keys of `providerId`'s values that some node in its scope references */
  usedKeys(doc: IRefTreeNode, providerId: string): string[] {
    const providerNode = [...treeNodes(doc)].find((node) => node.id === providerId);
    const provides = providerNode ? this.provides(providerNode.reference) : null;
    if (!providerNode || !provides) return [];
    const keys = new Set<string>();
    for (const node of this.scopeOf(doc, providerNode, provides.name)) {
      for (const value of Object.values(node.settings ?? {})) {
        const parsed = isRefValue(value) ? parseRef(value.$ref) : null;
        if (parsed?.name === provides.name) keys.add(parsed.key);
      }
    }
    return [...keys];
  }
}
