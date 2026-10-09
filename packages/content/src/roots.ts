// The project's ROOTS (ADR-0052): what every published page and prefab needs of the code, kept
// beside the generation marker as `roots.json`. A page's entry names its root module (the ssr
// engine follows it) and the modules its nodes reference where the server renders them; a
// prefab's entry names the modules of its blocks. The site isolate is composed with the closure
// of their union — the code of the published site, and nothing else — so a block the site uses
// is in place before the first visit. Written by every publish and deletion; a store that keeps
// no such file (dev) derives it from the live revisions when asked.
//
// A HINT, not a contract: a module missing from it (a library's prefab, a stale file) is learned
// by recomposition at the first visit — a render never depends on the file being right.
import type { ContentKind } from './model';

export const ROOTS_PATH = 'roots.json';

export interface IRootsEntry {
  /** a page's root module (a prefab has none of its own on a page) */
  readonly root?: string;
  /** the component modules (and fallbacks) its server-rendered nodes reference */
  readonly refs: readonly string[];
}

export interface IRootsFile {
  readonly v: 1;
  readonly pages: Readonly<Record<string, IRootsEntry>>;
  readonly prefabs: Readonly<Record<string, IRootsEntry>>;
}

export const EMPTY_ROOTS: IRootsFile = { v: 1, pages: {}, prefabs: {} };

interface INodeLike {
  readonly reference?: unknown;
  readonly fallback?: unknown;
  readonly ssr?: unknown;
  readonly lazy?: unknown;
  readonly provider?: unknown;
  readonly children?: readonly INodeLike[];
}

/** a module a render links: a component (prefab references are expanded, never linked) */
const isLinkable = (ref: unknown): ref is string => typeof ref === 'string' && /_t_component_/.test(ref);

/**
 * The modules a subtree needs where the server renders it — the rule the server's closure
 * follows: a branch marked `ssr: false`, a lazy one, one of a foreign provider is the browser's.
 */
function serverRefsOf(node: INodeLike, refs: Set<string>): void {
  if (node.ssr === false || node.lazy === true || typeof node.provider === 'string') return;
  if (isLinkable(node.reference)) refs.add(node.reference);
  if (isLinkable(node.fallback)) refs.add(node.fallback);
  for (const child of node.children ?? []) serverRefsOf(child, refs);
}

/**
 * The entry of one published document: a page's root and, when the page renders on the server
 * (`ssr: true` on its root), the modules of its tree; a prefab's blocks (it renders within a page,
 * so whatever page it lands in decides whether the server renders — its blocks are named either way).
 */
export function rootsEntryOf(kind: ContentKind, doc: unknown): IRootsEntry {
  const refs = new Set<string>();
  if (kind === 'prefabs') {
    const root = (doc as { root?: INodeLike } | null)?.root;
    for (const child of root?.children ?? []) serverRefsOf(child, refs);
    if (root && isLinkable(root.fallback)) refs.add(root.fallback);
    return { refs: [...refs].sort() };
  }
  const page = (doc ?? {}) as INodeLike;
  const root = isLinkable(page.reference) ? page.reference : undefined;
  if (page.ssr === true) serverRefsOf(page, refs);
  else if (isLinkable(page.fallback)) refs.add(page.fallback);
  return { ...(root ? { root } : {}), refs: [...refs].sort() };
}

/** the file with one entity's entry set (or removed, `entry` null) */
export function withRootsEntry(file: IRootsFile, kind: ContentKind, name: string, entry: IRootsEntry | null): IRootsFile {
  const own = { ...file[kind] };
  if (entry) own[name] = entry;
  else delete own[name];
  return { ...file, [kind]: own };
}

/** a file as read — tolerant: anything malformed is no entry, never a failure */
export function parseRoots(raw: unknown): IRootsFile {
  if (!raw || typeof raw !== 'object') return EMPTY_ROOTS;
  const section = (value: unknown): Record<string, IRootsEntry> => {
    const out: Record<string, IRootsEntry> = {};
    if (!value || typeof value !== 'object') return out;
    for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
      const e = entry as { root?: unknown; refs?: unknown } | null;
      if (!e || !Array.isArray(e.refs)) continue;
      out[name] = { ...(isLinkable(e.root) ? { root: e.root } : {}), refs: e.refs.filter(isLinkable) };
    }
    return out;
  };
  const file = raw as { pages?: unknown; prefabs?: unknown };
  return { v: 1, pages: section(file.pages), prefabs: section(file.prefabs) };
}

/** every module the published site names: the roots and the references, once each */
export function referencesOfRoots(file: IRootsFile): string[] {
  const all = new Set<string>();
  for (const entry of [...Object.values(file.pages), ...Object.values(file.prefabs)]) {
    if (entry.root) all.add(entry.root);
    for (const ref of entry.refs) all.add(ref);
  }
  return [...all].sort();
}
