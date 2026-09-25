// The page envelope as it ships: what nodes declared with useShippedSettings put in place of
// their settings. Its own module so it can be pinned without the whole render engine.

interface IShippableNode {
  readonly id: string;
  readonly settings?: unknown;
  readonly children?: readonly IShippableNode[];
}

/**
 * The tree with the settings nodes declared for shipping put in their place. Copies only the
 * paths that change; a node nobody declared ships as the document holds it.
 */
export function withShippedSettings<T extends object>(tree: T, shipped: ReadonlyMap<string, Record<string, unknown>>): T {
  if (!shipped.size) return tree;
  const walk = (node: IShippableNode): IShippableNode => {
    const own = shipped.get(node.id);
    const children = node.children?.map(walk);
    const childrenChanged = children?.some((child, i) => child !== node.children![i]) ?? false;
    if (!own && !childrenChanged) return node;
    return { ...node, ...(own ? { settings: own } : {}), ...(childrenChanged ? { children } : {}) };
  };
  return walk(tree as unknown as IShippableNode) as unknown as T;
}
