import { SingleDiToken } from '@distrojs/di';
import type { IRouteMatch } from '@distrojs/core';

// REFERENCES IN SETTINGS. A setting's value may be a literal or a reference to a value another
// block hands out: `{ "$ref": "i18n/k3" }` — provider name, slash, key. The block that hands it
// out is the PROVIDER: it declares a name and an adapter over its own settings in its module
// definition, and the same adapter answers in the page (resolution while rendering) and in the
// editor (a form reading and writing through the reference). This file is the framework-agnostic
// half: the value shape, the adapter contract and where a reference looks for its provider.

/** a setting that points at a value a provider hands out */
export interface IRefValue {
  readonly $ref: string;
}

export const isRefValue = (value: unknown): value is IRefValue => typeof value === 'object'
  && value !== null
  && !Array.isArray(value)
  && typeof (value as { $ref?: unknown }).$ref === 'string';

export const refValue = (name: string, key: string): IRefValue => ({ $ref: `${name}/${key}` });

/** `i18n/k3` → { name: 'i18n', key: 'k3' }; anything without both halves is not a reference */
export function parseRef(ref: string): { readonly name: string; readonly key: string } | null {
  const at = ref.indexOf('/');
  if (at <= 0 || at === ref.length - 1) return null;
  return { name: ref.slice(0, at), key: ref.slice(at + 1) };
}

/**
 * What a provider reads a value against: the VIEW the editor chose for it (i18n: which language
 * is being edited — null outside the editor) and the ROUTE of the request (null in the editor).
 */
export interface IRefContext {
  readonly view: unknown;
  readonly route: IRouteMatch | null;
}

/**
 * A provider's values, as pure functions over its OWN settings. Pure on purpose: the page runs
 * them while rendering, the editor runs them on the document it holds — one code, two realms.
 */
export interface IRefAdapter<TSettings = Record<string, unknown>> {
  read(settings: TSettings, key: string, ctx: IRefContext): unknown;
  /** the provider's settings with `key` holding `value` */
  write(settings: TSettings, key: string, value: unknown, ctx: IRefContext): TSettings;
  /** a fresh key holding `value` — how a literal setting becomes a reference */
  create(settings: TSettings, value: unknown, ctx: IRefContext): { readonly settings: TSettings; readonly key: string };
}

/** what a component module declares to become a provider (`provides` in its definition) */
export interface IRefProviderDeclaration<TSettings = Record<string, unknown>> {
  readonly name: string;
  readonly refs: IRefAdapter<TSettings>;
}

/** the part of a tree node the lookup reads */
export interface IRefTreeNode {
  readonly id: string;
  readonly reference: string;
  readonly settings?: Record<string, unknown>;
  readonly children?: readonly IRefTreeNode[];
}

/**
 * The document a node belongs to. A layout's blocks are expanded into the page with their ids
 * prefixed by the layout node's id (`n1/hdr`, see the content package's unit expansion), a page's
 * own blocks keep bare ids. References never cross documents: an article's words are stored in
 * the article, a layout's in the layout.
 */
export const documentOf = (id: string): string => {
  const at = id.indexOf('/');
  return at > 0 ? id.slice(0, at) : '';
};

const parentMaps = new WeakMap<IRefTreeNode, Map<string, IRefTreeNode>>();

function parentsOf(root: IRefTreeNode): Map<string, IRefTreeNode> {
  let parents = parentMaps.get(root);
  if (!parents) {
    parents = new Map();
    const walk = (node: IRefTreeNode) => {
      for (const child of node.children ?? []) {
        parents!.set(child.id, node);
        walk(child);
      }
    };
    walk(root);
    parentMaps.set(root, parents);
  }
  return parents;
}

export function findNode(root: IRefTreeNode, id: string): IRefTreeNode | null {
  if (root.id === id) return root;
  const parent = parentsOf(root).get(id);
  return parent?.children?.find((child) => child.id === id) ?? null;
}

export interface IFoundProvider {
  readonly node: IRefTreeNode;
  readonly provides: IRefProviderDeclaration;
}

/**
 * Every provider `consumerId` can reach, nearest first, one per name. LEXICAL, by the document:
 * a provider serves its parent's subtree (its siblings and everything under them) and its own;
 * walking up from the consumer, the nearest level that holds a name wins it, children before
 * the level's own node. Only providers of the consumer's own document count. A pure function of
 * the tree — the same answer on the server, in the browser and in the editor, whatever order
 * things render in.
 */
export function reachableRefProviders(
  root: IRefTreeNode,
  consumerId: string,
  declarationOf: (reference: string) => IRefProviderDeclaration | null | undefined,
  only?: string,
): IFoundProvider[] {
  const doc = documentOf(consumerId);
  const parents = parentsOf(root);
  const found: IFoundProvider[] = [];
  const names = new Set<string>();
  const consider = (node: IRefTreeNode): boolean => {
    if (documentOf(node.id) !== doc) return false;
    const declaration = declarationOf(node.reference);
    if (!declaration || names.has(declaration.name) || (only !== undefined && declaration.name !== only)) return false;
    names.add(declaration.name);
    found.push({ node, provides: declaration });
    return only !== undefined;
  };
  let level: IRefTreeNode | null | undefined = findNode(root, consumerId);
  let first = true;
  while (level) {
    for (const child of level.children ?? []) {
      if (child.id !== consumerId && consider(child)) return found;
    }
    if (!first && consider(level)) return found;
    first = false;
    level = parents.get(level.id);
  }
  return found;
}

/** the provider a reference named `name` in `consumerId`'s settings resolves against */
export function findRefProvider(
  root: IRefTreeNode,
  consumerId: string,
  name: string,
  declarationOf: (reference: string) => IRefProviderDeclaration | null | undefined,
): IFoundProvider | null {
  return reachableRefProviders(root, consumerId, declarationOf, name)[0] ?? null;
}

/** every node of the tree, depth first */
export function* treeNodes(root: IRefTreeNode): Generator<IRefTreeNode> {
  yield root;
  for (const child of root.children ?? []) yield* treeNodes(child);
}

/** every reference in a settings object resolved (top-level values only); the same object when none */
export function resolveRefs(
  settings: Record<string, unknown>,
  resolve: (ref: IRefValue) => unknown,
): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const [field, value] of Object.entries(settings)) {
    if (!isRefValue(value)) continue;
    out ??= { ...settings };
    out[field] = resolve(value);
  }
  return out ?? settings;
}

/**
 * The views the editor chose for providers, by provider name (i18n → { lang: 'ru' }). Every
 * application gets an empty store at birth; in a preview the editor's bridge fills it, on a live
 * page it stays empty — every view is null there.
 */
export interface IRefViews {
  snapshot(): Readonly<Record<string, unknown>>;
  subscribe(listener: () => void): () => void;
  set(views: Readonly<Record<string, unknown>>): void;
}

export const REF_VIEWS_TOKEN = new SingleDiToken<IRefViews>('REF_VIEWS_TOKEN');

export class MemoryRefViews implements IRefViews {
  private views: Readonly<Record<string, unknown>> = Object.freeze({});

  private readonly listeners = new Set<() => void>();

  readonly snapshot = (): Readonly<Record<string, unknown>> => this.views;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  set(views: Readonly<Record<string, unknown>>): void {
    if (views === this.views) return;
    this.views = views;
    for (const listener of [...this.listeners]) listener();
  }
}
