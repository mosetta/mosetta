import type { IRefProviderDeclaration } from './refs';

/** The part of a tree node the lookup reads. */
export interface IRefTreeNode {
  readonly id: string;
  readonly reference: string;
  readonly settings?: Record<string, unknown>;
  readonly children?: readonly IRefTreeNode[];
}

export interface IFoundProvider {
  readonly node: IRefTreeNode;
  readonly provides: IRefProviderDeclaration;
  /** How a reference addresses it: the role, or `#<id>`. */
  readonly name: string;
}

export type TDeclarationLookup = (reference: string) => IRefProviderDeclaration | null | undefined;

export interface IReachableRefProvidersOptions {
  readonly root: IRefTreeNode;
  readonly consumerId: string;
  readonly declarationOf: TDeclarationLookup;
  readonly only?: string;
}

export interface IFindRefProviderOptions {
  readonly root: IRefTreeNode;
  readonly consumerId: string;
  readonly name: string;
  readonly declarationOf: TDeclarationLookup;
}

/**
 * The document a node belongs to. A layout's blocks are expanded into the page with their ids
 * prefixed by the layout node's id (`n1/hdr`); a page's own blocks keep bare ids. References
 * never cross documents: an article's words are stored in the article, a layout's in the layout.
 */
export const documentOf = (id: string): string => {
  const at = id.indexOf('/');
  return at > 0 ? id.slice(0, at) : '';
};

/** An instance address prefix: `#<node id>`. */
export const INSTANCE_REF_PREFIX = '#';

/** How a reference names this provider node: its role, or `#<id>` (the id inside its own document). */
export function providerAddressOf(declaration: IRefProviderDeclaration, nodeId: string): string {
  if (declaration.addressedBy !== 'id') return declaration.name;
  const doc = documentOf(nodeId);
  return `${INSTANCE_REF_PREFIX}${doc ? nodeId.slice(doc.length + 1) : nodeId}`;
}

const parentMaps = new WeakMap<IRefTreeNode, Map<string, IRefTreeNode>>();

function parentsOf(root: IRefTreeNode): Map<string, IRefTreeNode> {
  let parents = parentMaps.get(root);
  if (!parents) {
    parents = new Map();
    const walk = (node: IRefTreeNode): void => {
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

/**
 * Pure lexical lookup for reference providers inside a blueprint tree.
 * Shared across server render, browser render, and the editor.
 */
export class RefTreeResolver {
  static *treeNodes(root: IRefTreeNode): Generator<IRefTreeNode> {
    yield root;
    for (const child of root.children ?? []) yield* RefTreeResolver.treeNodes(child);
  }

  static findNode(root: IRefTreeNode, id: string): IRefTreeNode | null {
    if (root.id === id) return root;
    const parent = parentsOf(root).get(id);
    return parent?.children?.find((child) => child.id === id) ?? null;
  }

  static reachable(options: IReachableRefProvidersOptions): IFoundProvider[] {
    const { root, consumerId, declarationOf, only } = options;
    const doc = documentOf(consumerId);
    const parents = parentsOf(root);
    const found: IFoundProvider[] = [];
    const names = new Set<string>();
    const consider = (node: IRefTreeNode): boolean => {
      if (documentOf(node.id) !== doc) return false;
      const declaration = declarationOf(node.reference);
      if (!declaration || declaration.addressedBy === 'id') return false;
      const name = declaration.name;
      if (names.has(name) || (only !== undefined && name !== only)) return false;
      names.add(name);
      found.push({ node, provides: declaration, name });
      return only !== undefined;
    };
    let level: IRefTreeNode | null | undefined = RefTreeResolver.findNode(root, consumerId);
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

  static find(options: IFindRefProviderOptions): IFoundProvider | null {
    const { root, consumerId, name, declarationOf } = options;
    if (name.startsWith(INSTANCE_REF_PREFIX)) {
      const doc = documentOf(consumerId);
      const id = name.slice(INSTANCE_REF_PREFIX.length);
      const node = RefTreeResolver.findNode(root, doc ? `${doc}/${id}` : id);
      const declaration = node ? declarationOf(node.reference) : null;
      return node && declaration?.addressedBy === 'id' ? { node, provides: declaration, name } : null;
    }
    return RefTreeResolver.reachable({ root, consumerId, declarationOf, only: name })[0] ?? null;
  }

  static instances(options: Omit<IReachableRefProvidersOptions, 'only'>): IFoundProvider[] {
    const { root, consumerId, declarationOf } = options;
    const doc = documentOf(consumerId);
    const out: IFoundProvider[] = [];
    for (const node of RefTreeResolver.treeNodes(root)) {
      if (node.id === consumerId || documentOf(node.id) !== doc) continue;
      const declaration = declarationOf(node.reference);
      if (declaration?.addressedBy === 'id') {
        out.push({ node, provides: declaration, name: providerAddressOf(declaration, node.id) });
      }
    }
    return out;
  }
}

/** @deprecated Use RefTreeResolver.treeNodes(...) instead. */
export function treeNodes(root: IRefTreeNode): Generator<IRefTreeNode> {
  return RefTreeResolver.treeNodes(root);
}

/** @deprecated Use RefTreeResolver.findNode(...) instead. */
export function findNode(root: IRefTreeNode, id: string): IRefTreeNode | null {
  return RefTreeResolver.findNode(root, id);
}

/** @deprecated Use RefTreeResolver.reachable(...) instead. */
export function reachableRefProviders(
  ...args: [root: IRefTreeNode, consumerId: string, declarationOf: TDeclarationLookup, only?: string]
): IFoundProvider[] {
  const [root, consumerId, declarationOf, only] = args;
  return RefTreeResolver.reachable({ root, consumerId, declarationOf, only });
}

/** @deprecated Use RefTreeResolver.find(...) instead. */
export function findRefProvider(
  ...args: [root: IRefTreeNode, consumerId: string, name: string, declarationOf: TDeclarationLookup]
): IFoundProvider | null {
  const [root, consumerId, name, declarationOf] = args;
  return RefTreeResolver.find({ root, consumerId, name, declarationOf });
}

/** @deprecated Use RefTreeResolver.instances(...) instead. */
export function instanceRefProviders(
  root: IRefTreeNode,
  consumerId: string,
  declarationOf: TDeclarationLookup,
): IFoundProvider[] {
  return RefTreeResolver.instances({ root, consumerId, declarationOf });
}
