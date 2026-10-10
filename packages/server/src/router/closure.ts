// SSR epic stage 2: which artifacts must enter the page's ssr isolate. Two pure pieces:
// the EFFECTIVE-SSR walk over the page tree (which module refs the server will render) and the
// transitive closure over the build's dependency-graph manifest (public dependencies.json).
// Pure and fetch-free — the strategy supplies the graph; pinned by unit tests.

import { parseDependencyFullId } from '@mosetta/runtime/naming';

interface ITreeNode {
  readonly reference?: unknown;
  readonly children?: readonly ITreeNode[];
  readonly fallback?: unknown;
  readonly ssr?: unknown;
  readonly lazy?: unknown;
  readonly provider?: unknown;
}

export type TDependencyGraph = Record<string, readonly string[]>;

// Effective-ssr rule (v1, agreed in the epic design): server rendering is ENABLED only by
// `ssr: true` on the ROOT; `ssr: false` prunes a subtree and cannot be re-enabled deeper (no
// islands); `lazy` subtrees are load-on-demand by definition → excluded; nodes pinned to a
// non-primary provider are excluded for now (the closure is resolved against the primary
// provider's graph only). Stage 4 applies THE SAME rule client-side as the hydration parity gate.
export function collectSsrRefs(root: ITreeNode): string[] {
  if (root.ssr !== true) return [];
  const refs: string[] = [];
  const walk = (node: ITreeNode): void => {
    if (node.ssr === false || node.lazy === true || typeof node.provider === 'string') return;
    if (typeof node.reference === 'string') refs.push(node.reference);
    // the fallback module may have to render server-side when its sibling branch throws
    if (typeof node.fallback === 'string') refs.push(node.fallback);
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return [...new Set(refs)];
}

// Transitive closure over the manifest. Ids absent from the graph are kept (the artifact may
// still exist — a module with no externalized deps) but contribute no edges.
export function resolveClosure(roots: readonly string[], graph: TDependencyGraph): string[] {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of graph[id] ?? []) queue.push(dep);
  }
  return [...seen];
}

// FLAT layout: all entities under modules/. The canon prefix remains
// the naming canon's dependency marker (see @mosetta/runtime naming.js, pinned by namingParity)
const DEP_PREFIX = '_ns_package_t_package_n_';

/** store-relative path of ANY entity file (js/css/asset) — one formula */
export function entityFilePath(id: string, file: string): string {
  return `modules/${id}/${file}`;
}

export function artifactPath(id: string): string {
  return entityFilePath(id, `${id}.js`);
}

/** a package entity (the cascade's dependency layer: a JS package or css) — by the naming canon */
export const isPackageEntityId = (id: string): boolean => id.startsWith(DEP_PREFIX);

/**
 * The packages the SSR RUNTIME provides itself — the react family the isolate substitutes at link
 * time (see the substitution map in ssr.ts). Their artifacts have no business in an isolate: the
 * runtime's own namespaces are what every client artifact links against, so composing and running
 * a browser build of react (or worse, of react-dom) next to them is pure weight — and for
 * `react-dom/client` it is weight that only exists so that a module which never calls it on the
 * server can be linked.
 *
 * Kept HERE, next to the closure, because it is the closure's business: the router must not
 * compose what the isolate will not use. Normalized specifiers (naming canon).
 */
export const RUNTIME_SUBSTITUTED = new Set(['react', 'react_jsx-runtime', 'react-dom', 'react-dom_client']);

/** a package artifact the ssr runtime substitutes — excluded from the isolate's closure */
export function isRuntimeSubstitutedId(id: string): boolean {
  const parsed = parseDependencyFullId(id);
  return parsed !== null && RUNTIME_SUBSTITUTED.has(parsed.normSpecifier);
}

/**
 * A css entity: package form whose specifier ends in `.css` — it has no JS facet (enters
 * neither the isolate's set nor the js preload). Deterministic from the id alone: specifier
 * dots survive normalizeSpecifier, while the normalized version after `_v_` contains no dots.
 */
export function isCssEntityId(id: string): boolean {
  if (!id.startsWith(DEP_PREFIX)) return false;
  const body = id.slice(DEP_PREFIX.length);
  const i = body.lastIndexOf('_v_');
  return i > 0 && body.slice(0, i).endsWith('.css');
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
 * The ssr facet of a page's root: a root is a COMPONENT module, its server facet shares namespace,
 * name and version — only the type differs. Null for anything that is not a component.
 */
export function ssrFullIdOf(rootReference: unknown): string | null {
  if (typeof rootReference !== 'string' || !rootReference.includes('_t_component_')) return null;
  return rootReference.replace('_t_component_', '_t_ssr_');
}
