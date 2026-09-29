// A LIVE UNIT is a tree embedded in a page by reference and always taken at its CURRENT
// published form — the reference names no version. Two sources:
//
//   _ns_pages_t_unit_n_<pageName>_v_live     a LAYOUT: a page of the project itself — the blog's
//                                            frame (header, footer, analytics), composed once from
//                                            blocks and referenced by every article
//   _ns_prefabs_t_unit_n_<prefabName>_v_live a PREFAB of the project's code distribution — the
//                                            platform's workbench: the project holds one frozen
//                                            node, the platform's deploy updates what it becomes
//
// Expansion happens on the server before a render (the live route and the draft preview alike):
// the node is replaced by the unit's blocks, and the node's own children — the article — land
// inside the unit's OUTLET block. Ids of the unit's blocks are prefixed with the node's id
// (`<node>/<inner>`), which is how the editor tells the frame's chrome from the page's own blocks;
// a setting that names a sibling block by id names it as authored (see localIdOf). One level
// only: a unit inside a unit is left as it is. Pure data in, pure data out — the caller brings the
// loader (a content provider, the distribution's public base, or a fake in a test).
import type { IModuleTreeNodeDoc } from './model';

export type { IModuleTreeNodeDoc } from './model';

export const UNIT_REFERENCE_RE = /^_ns_(pages|prefabs)_t_unit_n_([a-z][A-Za-z0-9]*)_v_live$/;

/** where a live unit comes from: a page of the project, or a prefab of its code distribution */
export type TUnitSource = 'pages' | 'prefabs';

export interface IUnitRef {
  readonly source: TUnitSource;
  readonly name: string;
}

/** the reference a page tree uses to embed the layout page `name` live */
export const unitReference = (name: string, source: TUnitSource = 'pages'): string => `_ns_${source}_t_unit_n_${name}_v_live`;

export const unitOf = (reference: string): IUnitRef | null => {
  const match = UNIT_REFERENCE_RE.exec(reference);
  return match ? { source: match[1] as TUnitSource, name: match[2] } : null;
};

/** the unit's name, whatever its source — null for a module reference */
export const unitNameOf = (reference: string): string | null => unitOf(reference)?.name ?? null;

/** the path of a distribution's prefab in its public code store (what the build writes) */
export const prefabPath = (name: string): string => `prefabs/${name}.unit.json`;

/** the outlet block: whatever module is named `outlet` (the ui-kit ships one) — its children are the page */
export const isOutletReference = (reference: string): boolean => /_t_component_n_outlet_v_/.test(reference);

/** the separator between a layout node's id and the ids of the blocks it expands into */
export const UNIT_ID_SEPARATOR = '/';

/** the layout node an expanded block belongs to, or null for a page's own block */
export const unitOwnerOf = (id: string): string | null => {
  const at = id.indexOf(UNIT_ID_SEPARATOR);
  return at > 0 ? id.slice(0, at) : null;
};

/**
 * A block's id as its document authored it — the expansion prefix dropped. A setting that names a
 * sibling block (a dock's panel naming its child) was written against these ids, so a block
 * resolving such a setting compares local ids: it works the same in a page and inside a unit.
 */
export const localIdOf = (id: string): string => id.slice(id.lastIndexOf(UNIT_ID_SEPARATOR) + 1);

export interface IExpandedUnit extends IUnitRef {
  readonly rev: number;
}

export interface IUnitSource {
  readonly root: IModuleTreeNodeDoc;
  /** the unit's revision: a layout's live revision, a prefab's content digest — keys the render cache */
  readonly rev: number;
}

export type TUnitLoader = (unit: IUnitRef) => Promise<IUnitSource | null>;

function prefixIds(node: IModuleTreeNodeDoc, prefix: string): IModuleTreeNodeDoc {
  return { ...node, id: `${prefix}${UNIT_ID_SEPARATOR}${node.id}`, children: (node.children ?? []).map((c) => prefixIds(c, prefix)) };
}

/** the outlet's children become the page's blocks; the first outlet in document order wins */
export function fillOutlet(nodes: IModuleTreeNodeDoc[], body: IModuleTreeNodeDoc[]): { nodes: IModuleTreeNodeDoc[]; filled: boolean } {
  let filled = false;
  const walk = (node: IModuleTreeNodeDoc): IModuleTreeNodeDoc => {
    if (filled) return node;
    if (isOutletReference(node.reference)) {
      filled = true;
      return { ...node, children: body };
    }
    return { ...node, children: (node.children ?? []).map(walk) };
  };
  return { nodes: nodes.map(walk), filled };
}

/** the node's slot travels to what replaces it: a layout in a `footer` slot stays in the footer */
function withSlot(nodes: IModuleTreeNodeDoc[], slot: string | undefined): IModuleTreeNodeDoc[] {
  return nodes.map((node) => {
    const { slot: own, ...rest } = node;
    void own;
    return slot === undefined ? rest : { ...rest, slot };
  });
}

/** chrome as rendered holds the PREVIOUS body inside its outlet — emptied before refilling */
function stripBody(node: IModuleTreeNodeDoc): IModuleTreeNodeDoc {
  if (isOutletReference(node.reference)) return { ...node, children: [] };
  return { ...node, children: (node.children ?? []).map(stripBody) };
}

/**
 * A layout node expanded from chrome ALREADY RENDERED: the editor's live tree updates carry the
 * raw document, and the preview realm re-expands it from what it shows right now — no server
 * round trip while the author types. Unknown chrome (a layout inserted a moment ago) stays a
 * raw node until the next server render.
 */
export function expandUnitsFrom(current: IModuleTreeNodeDoc, next: IModuleTreeNodeDoc): IModuleTreeNodeDoc {
  const chrome = new Map<string, IModuleTreeNodeDoc[]>();
  const collect = (nodes: readonly IModuleTreeNodeDoc[]) => {
    for (const node of nodes) {
      const owner = unitOwnerOf(node.id);
      if (owner !== null) {
        chrome.set(owner, [...(chrome.get(owner) ?? []), node]);
        continue; // the chrome's own children are part of it — no descent
      }
      collect(node.children ?? []);
    }
  };
  collect(current.children ?? []);
  const expand = (nodes: readonly IModuleTreeNodeDoc[]): IModuleTreeNodeDoc[] => nodes.flatMap((node) => {
    const body = expand(node.children ?? []);
    if (unitOf(node.reference) === null) return [{ ...node, children: body }];
    const known = chrome.get(node.id);
    if (!known) return [{ ...node, children: body }];
    // the outlet is refilled with the body as it is now; chrome ids already carry the prefix
    const { nodes: filled, filled: ok } = fillOutlet(known.map((n) => stripBody(n)), body);
    return withSlot(ok ? filled : [...filled, ...body], node.slot);
  });
  return { ...next, children: expand(next.children ?? []) };
}

// a layout keeps its bare name in the key (`+blog@3`), a prefab is told apart by its source
const cacheName = (u: IUnitRef): string => (u.source === 'pages' ? u.name : `${u.source}.${u.name}`);

/**
 * Every layout node in the page replaced by its layout's blocks, the node's children inside the
 * outlet. A layout that cannot be loaded (unpublished, deleted) leaves the node's children in
 * place — the article still renders, only the frame is missing. Returns the expanded document and
 * the layouts it used with their revisions: they belong in the render's cache key.
 */
export async function expandUnits(doc: IModuleTreeNodeDoc, load: TUnitLoader): Promise<{ doc: IModuleTreeNodeDoc; units: IExpandedUnit[] }> {
  const units: IExpandedUnit[] = [];
  const loaded = new Map<string, Promise<IUnitSource | null>>();
  const source = (unit: IUnitRef) => {
    const key = `${unit.source}:${unit.name}`;
    let pending = loaded.get(key);
    if (!pending) {
      pending = load(unit);
      loaded.set(key, pending);
    }
    return pending;
  };
  const expandChildren = async (children: readonly IModuleTreeNodeDoc[]): Promise<IModuleTreeNodeDoc[]> => {
    const out: IModuleTreeNodeDoc[] = [];
    for (const child of children) {
      const ref = unitOf(child.reference);
      if (ref === null) {
        out.push({ ...child, children: await expandChildren(child.children ?? []) });
        continue;
      }
      const body = await expandChildren(child.children ?? []);
      const unit = await source(ref);
      if (!unit) {
        out.push(...withSlot(body, child.slot));
        continue;
      }
      if (!units.some((u) => u.source === ref.source && u.name === ref.name)) units.push({ ...ref, rev: unit.rev });
      const chrome = (unit.root.children ?? []).map((n) => prefixIds(n, child.id));
      const { nodes, filled } = fillOutlet(chrome, body);
      out.push(...withSlot(filled ? nodes : [...nodes, ...body], child.slot));
    }
    return out;
  };
  return { doc: { ...doc, children: await expandChildren(doc.children ?? []) }, units: units.sort((a, b) => cacheName(a).localeCompare(cacheName(b))) };
}

/** the cache-key suffix naming the units a render depends on: `+blog@3+prefabs.workbench@2711` */
export const unitsCacheSuffix = (units: readonly IExpandedUnit[]): string => units.map((u) => `+${cacheName(u)}@${u.rev}`).join('');

/** a small, stable number for a text — a prefab has no revision counter, its digest is its revision */
export function textDigest(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * The loader of a distribution's prefabs: `<publicBase>prefabs/<name>.unit.json`, revalidated by
 * ETag on every call (the deploy uploads prefabs uncached, with the catalog), its revision the
 * digest of what was read. Unreachable or absent → null, and the node renders without it.
 */
export function prefabLoader(publicBase: string, fetchImpl: typeof fetch = fetch): (name: string) => Promise<IUnitSource | null> {
  const known = new Map<string, { etag: string | null; unit: IUnitSource }>();
  return async (name) => {
    const cached = known.get(name);
    let res: Response;
    try {
      res = await fetchImpl(`${publicBase}${prefabPath(name)}`, { headers: cached?.etag ? { 'If-None-Match': cached.etag } : {} });
    } catch {
      return cached?.unit ?? null;
    }
    if (cached && res.status === 304) return cached.unit;
    if (!res.ok) return null;
    const text = await res.text();
    let root: unknown;
    try {
      root = (JSON.parse(text) as { root?: unknown }).root;
    } catch {
      return null;
    }
    if (!root || typeof root !== 'object') return null;
    const unit = { root: root as IModuleTreeNodeDoc, rev: textDigest(text) };
    known.set(name, { etag: res.headers.get('ETag'), unit });
    return unit;
  };
}
