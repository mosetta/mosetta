// A LIVE PREFAB is a tree embedded in a page by reference and always taken at its current published form.
import type { IBlueprintNodeDoc, IPrefabField } from './model';
import type { IUnitRef, IUnitSource } from './unitLoaders';

export type { IBlueprintNodeDoc, IPageDoc, IPrefabDoc, IPrefabField } from './model';
export {
  prefabPath,
  textDigest,
  UnitLoaders,
  prefabLoader,
  contentPrefabLoader,
  manifestPrefabLoader,
  projectNamespaceOf,
  PREFAB_CANVAS_PATTERN,
  prefabAsPage,
  pageAsPrefab,
  namespaceOfReference,
  withoutDistributions,
} from './unitLoaders';
export type { IUnitRef, IUnitSource } from './unitLoaders';

export const PREFAB_REFERENCE_RE = /^_ns_([a-z0-9][a-z0-9-]*)_t_prefab_n_([a-z][A-Za-z0-9]*)_v_live$/;
/** kept for the callers that say "unit": a live prefab is the only kind */
export const UNIT_REFERENCE_RE = PREFAB_REFERENCE_RE;

/** the reference a page tree uses to embed a prefab live */
export const prefabReference = (namespace: string, name: string): string => `_ns_${namespace}_t_prefab_n_${name}_v_live`;
export const unitReference = prefabReference;

export const unitOf = (reference: string): IUnitRef | null => {
  const match = PREFAB_REFERENCE_RE.exec(reference);
  return match ? { namespace: match[1], name: match[2] } : null;
};

/** the prefab's name — null for a module reference */
export const unitNameOf = (reference: string): string | null => unitOf(reference)?.name ?? null;

/** the outlet block: whatever module is named `outlet` (the ui-kit ships one) — its children are the page */
export const isOutletReference = (reference: string): boolean => /_t_component_n_outlet_v_/.test(reference);

/** the separator between a prefab node's id and the ids of the blocks it expands into */
export const UNIT_ID_SEPARATOR = '/';

/** the prefab node an expanded block belongs to, or null for a page's own block */
export const unitOwnerOf = (id: string): string | null => {
  const at = id.indexOf(UNIT_ID_SEPARATOR);
  return at > 0 ? id.slice(0, at) : null;
};

/** A block's id as its document authored it — the expansion prefix dropped. */
export const localIdOf = (id: string): string => id.slice(id.lastIndexOf(UNIT_ID_SEPARATOR) + 1);

/** an instance's values of the open fields: block id -> setting -> value */
export type TFieldValues = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** the settings key an instance keeps its open fields' values under */
export const FIELDS_SETTING = 'fields';

export interface IExpandedUnit extends IUnitRef {
  readonly rev: number;
}

export type TUnitLoader = (unit: IUnitRef) => Promise<IUnitSource | null>;

interface IInstantiateContext {
  readonly prefix: string;
  readonly open: ReadonlyMap<string, readonly string[]>;
  readonly values: TFieldValues;
}

const fieldValuesOf = (node: IBlueprintNodeDoc): TFieldValues => {
  const raw: unknown = node.settings?.[FIELDS_SETTING];
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as TFieldValues : {};
};

const openFields = (fields: readonly IPrefabField[] | undefined): Map<string, string[]> => {
  const open = new Map<string, string[]>();
  for (const f of fields ?? []) open.set(f.node, [...(open.get(f.node) ?? []), f.setting]);
  return open;
};

function instantiate(node: IBlueprintNodeDoc, ctx: IInstantiateContext): IBlueprintNodeDoc {
  const settable = ctx.open.get(node.id) ?? [];
  const own = ctx.values[node.id] ?? {};
  const given = settable.filter((s) => own[s] !== undefined);
  const settings = given.length
    ? { ...(node.settings ?? {}), ...Object.fromEntries(given.map((s) => [s, own[s]])) }
    : node.settings;
  return {
    ...node,
    ...(settings ? { settings } : {}),
    id: `${ctx.prefix}${UNIT_ID_SEPARATOR}${node.id}`,
    children: (node.children ?? []).map((c) => instantiate(c, ctx)),
  };
}

function withSlot(nodes: IBlueprintNodeDoc[], slot: string | undefined): IBlueprintNodeDoc[] {
  return nodes.map((node) => {
    const { slot: own, ...rest } = node;
    void own;
    return slot === undefined ? rest : { ...rest, slot };
  });
}

function stripBody(node: IBlueprintNodeDoc): IBlueprintNodeDoc {
  if (isOutletReference(node.reference)) return { ...node, children: [] };
  return { ...node, children: (node.children ?? []).map(stripBody) };
}

function refill(node: IBlueprintNodeDoc, values: TFieldValues): IBlueprintNodeDoc {
  const own = values[localIdOf(node.id)];
  const settings = own ? { ...(node.settings ?? {}), ...own } : node.settings;
  return { ...node, ...(settings ? { settings } : {}), children: (node.children ?? []).map((c) => refill(c, values)) };
}

const cacheName = (u: IUnitRef): string => `${u.namespace}.${u.name}`;

/** Expands live prefab references in blueprint documents, filling outlets and open fields. */
export class UnitExpander {
  /** the outlet's children become the page's blocks; the first outlet in document order wins */
  static fillOutlet(nodes: IBlueprintNodeDoc[], body: IBlueprintNodeDoc[]): { nodes: IBlueprintNodeDoc[]; filled: boolean } {
    let filled = false;
    const walk = (node: IBlueprintNodeDoc): IBlueprintNodeDoc => {
      if (filled) return node;
      if (isOutletReference(node.reference)) {
        filled = true;
        return { ...node, children: body };
      }
      return { ...node, children: (node.children ?? []).map(walk) };
    };
    return { nodes: nodes.map(walk), filled };
  }

  /** Re-expands a document from already-rendered prefab blocks without a server round trip. */
  static expandFrom(current: IBlueprintNodeDoc, next: IBlueprintNodeDoc): IBlueprintNodeDoc {
    const chrome = new Map<string, IBlueprintNodeDoc[]>();
    const collect = (nodes: readonly IBlueprintNodeDoc[], within: string | null): void => {
      for (const node of nodes) {
        const owner = unitOwnerOf(node.id);
        if (owner !== null && owner !== within) {
          chrome.set(owner, [...(chrome.get(owner) ?? []), node]);
          collect(node.children ?? [], owner);
          continue;
        }
        collect(node.children ?? [], within);
      }
    };
    collect(current.children ?? [], null);
    const expand = (nodes: readonly IBlueprintNodeDoc[]): IBlueprintNodeDoc[] => nodes.flatMap((node) => {
      const body = expand(node.children ?? []);
      if (unitOf(node.reference) === null) return [{ ...node, children: body }];
      const known = chrome.get(node.id);
      if (!known) return [{ ...node, children: body }];
      const values = fieldValuesOf(node);
      const { nodes: filled, filled: ok } = UnitExpander.fillOutlet(known.map((n) => refill(stripBody(n), values)), body);
      return withSlot(ok ? filled : [...filled, ...body], node.slot);
    });
    return { ...next, children: expand(next.children ?? []) };
  }

  /** Replaces every prefab node with its prefab's blocks, filling outlets and open fields. */
  static async expand(
    doc: IBlueprintNodeDoc,
    load: TUnitLoader,
  ): Promise<{ doc: IBlueprintNodeDoc; units: IExpandedUnit[] }> {
    const units: IExpandedUnit[] = [];
    const loaded = new Map<string, Promise<IUnitSource | null>>();
    const source = (unit: IUnitRef): Promise<IUnitSource | null> => {
      const key = `${unit.namespace}:${unit.name}`;
      let pending = loaded.get(key);
      if (!pending) {
        pending = load(unit);
        loaded.set(key, pending);
      }
      return pending;
    };
    const prefetch = (node: IBlueprintNodeDoc): void => {
      const ref = unitOf(node.reference);
      if (ref) void source(ref).catch(() => null);
      for (const child of node.children ?? []) prefetch(child);
    };
    prefetch(doc);
    const expandChildren = async (children: readonly IBlueprintNodeDoc[]): Promise<IBlueprintNodeDoc[]> => {
      const out: IBlueprintNodeDoc[] = [];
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
        if (!units.some((u) => u.namespace === ref.namespace && u.name === ref.name)) units.push({ ...ref, rev: unit.rev });
        const ctx: IInstantiateContext = { prefix: child.id, open: openFields(unit.fields), values: fieldValuesOf(child) };
        const chrome = (unit.root.children ?? []).map((n) => instantiate(n, ctx));
        const { nodes, filled } = UnitExpander.fillOutlet(chrome, body);
        out.push(...withSlot(filled ? nodes : [...nodes, ...body], child.slot));
      }
      return out;
    };
    return {
      doc: { ...doc, children: await expandChildren(doc.children ?? []) },
      units: units.sort((a, b) => cacheName(a).localeCompare(cacheName(b))),
    };
  }
}

/** @deprecated Use UnitExpander.fillOutlet(...) instead. */
export function fillOutlet(nodes: IBlueprintNodeDoc[], body: IBlueprintNodeDoc[]): { nodes: IBlueprintNodeDoc[]; filled: boolean } {
  return UnitExpander.fillOutlet(nodes, body);
}

/** @deprecated Use UnitExpander.expandFrom(...) instead. */
export function expandUnitsFrom(current: IBlueprintNodeDoc, next: IBlueprintNodeDoc): IBlueprintNodeDoc {
  return UnitExpander.expandFrom(current, next);
}

/** @deprecated Use UnitExpander.expand(...) instead. */
export async function expandUnits(
  doc: IBlueprintNodeDoc,
  load: TUnitLoader,
): Promise<{ doc: IBlueprintNodeDoc; units: IExpandedUnit[] }> {
  return UnitExpander.expand(doc, load);
}

/** the cache-key suffix naming the prefabs a render depends on: `+acme.header@3+mosetta-editor.workbench@2711` */
export const unitsCacheSuffix = (units: readonly IExpandedUnit[]): string => units.map((u) => `+${cacheName(u)}@${u.rev}`).join('');
