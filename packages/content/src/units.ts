// A LAYOUT is a page used inside other pages: the blog's frame — header, footer, the analytics
// script — composed once from blocks and referenced LIVE by every article. The reference is a
// tree node like any other, its `reference` names the layout page instead of a module:
//
//   _ns_pages_t_unit_n_<pageName>_v_live
//
// Expansion happens on the server before a render (the live route and the draft preview alike):
// the node is replaced by the layout's blocks, and the node's own children — the article — land
// inside the layout's OUTLET block. Ids of the layout's blocks are prefixed with the node's id
// (`<node>/<inner>`), which is how the editor tells the frame's chrome from the page's own blocks.
// One level only: a layout inside a layout is left as it is. Pure data in, pure data out — the
// caller brings the loader (a content provider, or a fake in a test).
import type { IModuleTreeNodeDoc } from './model';

export type { IModuleTreeNodeDoc } from './model';

export const UNIT_REFERENCE_RE = /^_ns_pages_t_unit_n_([a-z][A-Za-z0-9]*)_v_live$/;

/** the reference a page tree uses to embed the layout page `name` live */
export const unitReference = (name: string): string => `_ns_pages_t_unit_n_${name}_v_live`;

export const unitNameOf = (reference: string): string | null => UNIT_REFERENCE_RE.exec(reference)?.[1] ?? null;

/** the outlet block: whatever module is named `outlet` (the ui-kit ships one) — its children are the page */
export const isOutletReference = (reference: string): boolean => /_t_component_n_outlet_v_/.test(reference);

/** the separator between a layout node's id and the ids of the blocks it expands into */
export const UNIT_ID_SEPARATOR = '/';

/** the layout node an expanded block belongs to, or null for a page's own block */
export const unitOwnerOf = (id: string): string | null => {
  const at = id.indexOf(UNIT_ID_SEPARATOR);
  return at > 0 ? id.slice(0, at) : null;
};

export interface IExpandedUnit {
  readonly name: string;
  readonly rev: number;
}

export interface IUnitSource {
  readonly root: IModuleTreeNodeDoc;
  readonly rev: number;
}

export type TUnitLoader = (name: string) => Promise<IUnitSource | null>;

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
    if (unitNameOf(node.reference) === null) return [{ ...node, children: body }];
    const known = chrome.get(node.id);
    if (!known) return [{ ...node, children: body }];
    // the outlet is refilled with the body as it is now; chrome ids already carry the prefix
    const { nodes: filled, filled: ok } = fillOutlet(known.map((n) => stripBody(n)), body);
    return withSlot(ok ? filled : [...filled, ...body], node.slot);
  });
  return { ...next, children: expand(next.children ?? []) };
}

/**
 * Every layout node in the page replaced by its layout's blocks, the node's children inside the
 * outlet. A layout that cannot be loaded (unpublished, deleted) leaves the node's children in
 * place — the article still renders, only the frame is missing. Returns the expanded document and
 * the layouts it used with their revisions: they belong in the render's cache key.
 */
export async function expandUnits(doc: IModuleTreeNodeDoc, load: TUnitLoader): Promise<{ doc: IModuleTreeNodeDoc; units: IExpandedUnit[] }> {
  const units: IExpandedUnit[] = [];
  const loaded = new Map<string, Promise<IUnitSource | null>>();
  const source = (name: string) => {
    let pending = loaded.get(name);
    if (!pending) {
      pending = load(name);
      loaded.set(name, pending);
    }
    return pending;
  };
  const expandChildren = async (children: readonly IModuleTreeNodeDoc[]): Promise<IModuleTreeNodeDoc[]> => {
    const out: IModuleTreeNodeDoc[] = [];
    for (const child of children) {
      const name = unitNameOf(child.reference);
      if (name === null) {
        out.push({ ...child, children: await expandChildren(child.children ?? []) });
        continue;
      }
      const body = await expandChildren(child.children ?? []);
      const unit = await source(name);
      if (!unit) {
        out.push(...withSlot(body, child.slot));
        continue;
      }
      if (!units.some((u) => u.name === name)) units.push({ name, rev: unit.rev });
      const chrome = (unit.root.children ?? []).map((n) => prefixIds(n, child.id));
      const { nodes, filled } = fillOutlet(chrome, body);
      out.push(...withSlot(filled ? nodes : [...nodes, ...body], child.slot));
    }
    return out;
  };
  return { doc: { ...doc, children: await expandChildren(doc.children ?? []) }, units: units.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** the cache-key suffix naming the layouts a render depends on: `+blog@3+site@1` */
export const unitsCacheSuffix = (units: readonly IExpandedUnit[]): string => units.map((u) => `+${u.name}@${u.rev}`).join('');
