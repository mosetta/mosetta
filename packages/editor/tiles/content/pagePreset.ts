// A NEW PAGE STARTS FROM THE SITE'S PAGE PRESET: the prefab `pagePreset` — the blocks every new page
// of the site begins with (its theme, its translations, a sign-in wrapper, whatever the site wants
// on all of its pages), and an OUTLET block where the page's own blocks go. A site without one starts
// its pages in the frame of its home page: the prefabs that page is built in, one inside the other.
// The preset is COPIED into the page, not referenced: changing it changes the pages made after,
// never the ones made before. One rule for every way a page is made — the editor's Create, the
// assistant's create_page — so no author has to remember what a page of this site needs.
import type { IBlueprintNodeDoc } from '@mosetta/content';
import { isOutletReference, unitOf } from '@mosetta/content/units';

/** the prefab a site names its page preset by */
export const PAGE_PRESET = 'pagePreset';

/** where a new page's start came from: the site's preset, or its home page's frame */
export type TPageStart = 'pagePreset' | 'home';

type TNode = IBlueprintNodeDoc;

const idsIn = (nodes: readonly TNode[]): string[] => nodes.flatMap((node) => [node.id, ...idsIn(node.children ?? [])]);

/**
 * The frame of a home page: its blocks while they are one prefab inside another, outermost first,
 * each without the page's own blocks — none when the page's blocks are not one prefab.
 */
export function homeFrameOf(home: readonly TNode[]): TNode[] {
  const chain: TNode[] = [];
  for (let level = home; level.length === 1 && unitOf(level[0].reference); level = level[0].children ?? []) chain.push(level[0]);
  return chain.reduceRight<TNode[]>((inner, { children: _children, ...node }) => [{ ...node, children: inner }], []);
}

/** the first outlet of a tree in document order, as the path of child indexes leading to it */
function outletPath(nodes: readonly TNode[]): number[] | null {
  for (let i = 0; i < nodes.length; i++) {
    if (isOutletReference(nodes[i].reference)) return [i];
    const below = outletPath(nodes[i].children ?? []);
    if (below) return [i, ...below];
  }
  return null;
}

/** the tree with the node at `path` replaced by `content` */
function replacedAt(nodes: readonly TNode[], path: readonly number[], content: readonly TNode[]): TNode[] {
  const [at, ...rest] = path;
  if (!rest.length) return [...nodes.slice(0, at), ...content, ...nodes.slice(at + 1)];
  return nodes.map((node, i) => (i === at ? { ...node, children: replacedAt(node.children ?? [], rest, content) } : node));
}

/** the tree with `content` added to its innermost block while the blocks are one inside another */
function appendedInside(nodes: readonly TNode[], content: readonly TNode[]): TNode[] {
  if (nodes.length !== 1) return [...nodes, ...content];
  const [only] = nodes;
  const children = only.children ?? [];
  return [{ ...only, children: children.length === 1 ? appendedInside(children, content) : [...children, ...content] }];
}

/** the start's blocks renamed where the page's own blocks already have an id: the page's ids stay */
function withFreeIds(nodes: readonly TNode[], taken: Set<string>): TNode[] {
  return nodes.map((node) => {
    let id = node.id;
    if (taken.has(id)) {
      let n = 1;
      while (taken.has(`${node.id}-preset${n > 1 ? n : ''}`)) n++;
      id = `${node.id}-preset${n > 1 ? n : ''}`;
    }
    taken.add(id);
    return { ...node, id, children: withFreeIds(node.children ?? [], taken) };
  });
}

/**
 * A new page's blocks: the start's (a copy) with the page's own `content` in its outlet — or, with
 * no outlet, inside its innermost block. Content that already begins with a prefab of the start's
 * (its author built the frame) is taken as it is; so is everything when the start is empty.
 */
export function startedPage(start: readonly TNode[], content: readonly TNode[]): { children: TNode[]; started: boolean } {
  const startPrefabs = new Set(start.map((node) => node.reference).filter((reference) => unitOf(reference)));
  if (!start.length || content.some((node) => startPrefabs.has(node.reference))) return { children: [...content], started: false };
  const copy = withFreeIds(structuredClone(start), new Set(idsIn(content)));
  const path = outletPath(copy);
  return { children: path ? replacedAt(copy, path, content) : appendedInside(copy, content), started: true };
}
