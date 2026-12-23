// SSR epic stage 2: which artifacts must enter the page's ssr isolate. Two pure pieces:
// the EFFECTIVE-SSR walk over the page tree (which module refs the server will render) and the
// transitive closure over the build's dependency-graph manifest (public dependencies.json).
// Pure and fetch-free — the strategy supplies the graph; pinned by unit tests.

import { canonicalDepSpecifier, depCdnPath, entityArtifactPath, formatTileId, isDepId, parseBlueprintRef, parseDepId, parseTileId } from '@mosetta/runtime/naming';

export { canonicalDepSpecifier };

interface ITreeNode {
  readonly reference?: unknown;
  readonly children?: readonly ITreeNode[];
  readonly fallback?: unknown;
  readonly ssr?: unknown;
  readonly lazy?: unknown;
  readonly extensions?: Readonly<Record<string, readonly { readonly reference?: unknown }[]>>;
}

export type TDependencyGraph = Record<string, readonly string[]>;

// Effective-ssr rule (v1, agreed in the epic design): server rendering is ENABLED only by
// `ssr: true` on the ROOT; `ssr: false` prunes a subtree and cannot be re-enabled deeper (no
// islands); `lazy` subtrees are load-on-demand by definition → excluded. Where a module's code
// lies is the catalog's business, not the tree's: every source's entities are one graph.
// Stage 4 applies THE SAME rule client-side as the hydration parity gate.
const canonicalSsrRef = (ref: string): string => {
  const parsed = parseBlueprintRef(ref);
  return parsed ? formatTileId(parsed) : ref;
};

export function collectSsrRefs(root: ITreeNode): string[] {
  if (root.ssr !== true) return [];
  const refs: string[] = [];
  const walk = (node: ITreeNode): void => {
    if (node.ssr === false || node.lazy === true) return;
    if (typeof node.reference === 'string') refs.push(canonicalSsrRef(node.reference));
    // the fallback module may have to render server-side when its sibling branch throws
    if (typeof node.fallback === 'string') refs.push(canonicalSsrRef(node.fallback));
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  if (root.extensions && typeof root.extensions === 'object') {
    for (const entries of Object.values(root.extensions)) {
      for (const entry of entries ?? []) {
        if (typeof entry?.reference === 'string') refs.push(canonicalSsrRef(entry.reference));
      }
    }
  }
  return [...new Set(refs)];
}

/** Read edges only once per reachable id, preserving the manifest's breadth-first order. */
export function walkClosure(roots: readonly string[], edges: (id: string) => readonly string[] | undefined): string[] {
  // Set iterators visit newly appended ids in order, without queueing duplicates.
  const seen = new Set(roots);
  for (const id of seen) {
    for (const dep of edges(id) ?? []) seen.add(dep);
  }
  return [...seen];
}

// Transitive closure over the manifest. Ids absent from the graph are kept (the artifact may
// still exist — a module with no externalized deps) but contribute no edges.
export function resolveClosure(roots: readonly string[], graph: TDependencyGraph): string[] {
  return walkClosure(roots, id => graph[id]);
}

/** Store-relative directory of a tile or dependency entity. */
export function entityDirOf(id: string): string {
  const cdn = depCdnPath(id);
  if (cdn) return cdn.slice(0, cdn.lastIndexOf('/'));
  const parsed = parseBlueprintRef(id);
  if (parsed) {
    return parsed.facet === 'distribution'
      ? `${parsed.pkg}@${parsed.version}`
      : `${parsed.pkg}@${parsed.version}/${parsed.tile}`;
  }
  return id;
}

/** store-relative path of ANY entity file (js/css/asset) — one formula */
export function entityFilePath(id: string, file: string): string {
  return `${entityDirOf(id)}/${file}`;
}

export function artifactPath(id: string): string {
  return entityArtifactPath(id) ?? `${id}.js`;
}

/** a package entity (the cascade's dependency layer: a JS package or css) — by the naming canon */
export const isPackageEntityId = (id: string): boolean => isDepId(id);

/**
 * The packages the SSR RUNTIME provides itself — the react family the isolate substitutes at link
 * time (see the substitution map in ssr.ts).
 */
export const RUNTIME_SUBSTITUTED = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']);

/** a package artifact the ssr runtime substitutes — excluded from the isolate's closure */
export function isRuntimeSubstitutedId(id: string): boolean {
  const parsed = parseDepId(id);
  if (!parsed) return false;
  return RUNTIME_SUBSTITUTED.has(parsed.specifier) || RUNTIME_SUBSTITUTED.has(canonicalDepSpecifier(parsed));
}

/** A css entity: package form whose subpath ends in `.css` — it has no JS facet. */
export function isCssEntityId(id: string): boolean {
  const parsed = parseDepId(id);
  return parsed !== null && (parsed.subpath?.endsWith('.css') ?? false);
}

// Identity of a COMPOSITION (preview isolates): what modules enter the isolate + the version
// policy they link under. A draft mutates under its rev, so its isolate cannot be keyed by
// revision — but the composition only changes when a module is inserted/removed (or the policy
// edited), so the hash IS the isolate identity: settings edits reuse the cached isolate (the doc
// is fetched per request), insertions produce a new one with the new sibling composed in.
// FNV-1a, order-insensitive over ids; hex-36 keeps cacheIds short.
export function closureHash(ids: readonly string[], versionsConfig?: unknown): string {
  const input = `${[...ids].sort().join(',')}|${JSON.stringify(versionsConfig ?? null)}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/**
 * The ssr facet of a page's root: a root is a COMPONENT module, its server facet shares package,
 * tile and version — only the facet differs. Null for anything that is not a versioned component.
 */
export function ssrFullIdOf(rootReference: unknown): string | null {
  if (typeof rootReference !== 'string') return null;
  const parsed = parseBlueprintRef(rootReference);
  if (!parsed || parsed.facet !== 'component' || parsed.version === 'live') return null;
  return formatTileId({ ...parsed, facet: 'ssr' });
}

export const ACTION_ROUTE_PREFIX = '/api/server-action/';
const ACTION_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** Parse `/api/server-action/<pkg>@<ver>/<tile>/server/<actionName>`, returning null if malformed. */
export function parseServerActionRoute(pathname: string): { readonly fullId: string; readonly actionName: string } | null {
  if (!pathname.startsWith(ACTION_ROUTE_PREFIX)) return null;
  const rest = pathname.slice(ACTION_ROUTE_PREFIX.length).replace(/\/+$/, '');
  const slash = rest.lastIndexOf('/');
  if (slash <= 0) return null;
  const fullId = rest.slice(0, slash);
  const actionName = rest.slice(slash + 1);
  if (!actionName || actionName === '.' || actionName === '..' || !ACTION_NAME_RE.test(actionName)) return null;
  const parsed = parseTileId(fullId);
  if (!parsed || parsed.facet !== 'server' || parsed.version === 'live') return null;
  return { fullId, actionName };
}
