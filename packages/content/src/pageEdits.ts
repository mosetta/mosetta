import type { IBlueprintNodeDoc, IPageAction, IPageDoc, IPrefabField } from './model';
import { findNodeDoc, insertChildInDoc, moveNodeInDoc, recordAction, removeNodeFromDoc, setNodeSsrInDoc } from './editing';

/**
 * A change an assistant asked for that cannot be made as asked — said back to it as the tool's
 * answer (what was wrong, and how to ask), never a failure of the site.
 */
export class PageEditError extends Error {
  constructor(message: string, readonly details?: unknown) {
    super(message);
  }
}

const McpToolError = PageEditError;

// A PAGE AS AN ASSISTANT READS AND CHANGES IT — without carrying it whole through the model. A
// page of an article is mostly its words in every language (the i18n block's values); the model
// gets an OUTLINE (the tree, a line a block, its settings in short, every reference shown with the
// words it leads to and where they are kept), one BRANCH whole when it needs one, and changes the
// draft by OPERATIONS the platform applies with the editor's own tree functions. An edit is one
// step of the draft's history: the workbench's Undo takes it back like any edit of its own.

/** the parts of a canonical reference: `_ns_<namespace>_t_<type>_n_<name>_v_<version>` */
export function referenceParts(reference: string): { namespace: string; type: string; name: string; version: string } | null {
  const m = /^_ns_(.+?)_t_([a-z][A-Za-z0-9]*)_n_(.+)_v_([A-Za-z0-9_]+)$/.exec(reference);
  return m ? { namespace: m[1], type: m[2], name: m[3], version: m[4].replace(/_/g, '.') } : null;
}

const blockOf = (reference: string): string => {
  const parts = referenceParts(reference);
  if (!parts) return reference;
  if (parts.type === 'prefab') return `prefab ${parts.namespace}/${parts.name}`;
  return `${parts.namespace}/${parts.name}${parts.type === 'component' ? '' : ` (${parts.type})`}`;
};

// ---- references in settings (`{ "$ref": "i18n/t51" }`) ----

const isRef = (value: unknown): value is { $ref: string } => typeof value === 'object' && value !== null && !Array.isArray(value)
  && typeof (value as { $ref?: unknown }).$ref === 'string';

/** the document a node belongs to: a layout's blocks carry their layout node's id as a prefix */
const documentOf = (id: string): string => {
  const at = id.indexOf('/');
  return at > 0 ? id.slice(0, at) : '';
};

function parentsOf(root: IBlueprintNodeDoc): Map<string, IBlueprintNodeDoc> {
  const parents = new Map<string, IBlueprintNodeDoc>();
  const walk = (node: IBlueprintNodeDoc) => {
    for (const child of node.children ?? []) {
      parents.set(child.id, node);
      walk(child);
    }
  };
  walk(root);
  return parents;
}

/**
 * The block a reference in `consumerId`'s settings reads from — for showing it, not for rendering:
 * the runtime's own lookup (lexical, by the document: the nearest level that holds a provider of
 * that name, children before the level's own node) told by the block's name, since the module
 * definitions that declare providers are not at hand here. `#<id>` names a node of the document.
 */
function providerOf(root: IBlueprintNodeDoc, parents: Map<string, IBlueprintNodeDoc>, consumerId: string, name: string): IBlueprintNodeDoc | null {
  const doc = documentOf(consumerId);
  if (name.startsWith('#')) return findNodeDoc(root, doc ? `${doc}/${name.slice(1)}` : name.slice(1));
  const provides = (node: IBlueprintNodeDoc) => documentOf(node.id) === doc && referenceParts(node.reference)?.name === name;
  let level: IBlueprintNodeDoc | null | undefined = findNodeDoc(root, consumerId);
  let first = true;
  while (level) {
    for (const child of level.children ?? []) if (child.id !== consumerId && provides(child)) return child;
    if (!first && provides(level)) return level;
    first = false;
    level = parents.get(level.id);
  }
  return null;
}

export interface IResolvedRef {
  /** the setting holding the reference */
  readonly setting: string;
  readonly ref: string;
  /** where the value is kept: a node, and the path in its settings; null — no provider found */
  readonly at: { readonly node: string; readonly path: readonly string[] } | null;
  readonly value: unknown;
}

function resolveRef(root: IBlueprintNodeDoc, parents: Map<string, IBlueprintNodeDoc>, consumerId: string, setting: string, ref: string): IResolvedRef {
  const slash = ref.indexOf('/');
  const name = slash > 0 ? ref.slice(0, slash) : ref;
  const key = slash > 0 ? ref.slice(slash + 1) : '';
  const provider = key ? providerOf(root, parents, consumerId, name) : null;
  const values = provider?.settings?.values;
  // a provider that keeps its values by key (i18n: `values[key][language]`) shows them; another
  // provider's value is its own business
  if (provider && typeof values === 'object' && values !== null && key in values) {
    return { setting, ref, at: { node: provider.id, path: ['values', key] }, value: (values as Record<string, unknown>)[key] };
  }
  return { setting, ref, at: provider ? { node: provider.id, path: [] } : null, value: undefined };
}

// ---- the outline ----

const TEXT_MAX = 70;

const clip = (text: string): string => JSON.stringify(text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text);

function short(value: unknown): string {
  if (typeof value === 'string') return clip(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  if (Array.isArray(value)) return `[…${value.length}]`;
  if (typeof value === 'object') return `{…${Object.keys(value).length}}`;
  return '?';
}

function shortRef(resolved: IResolvedRef, defaultLanguage: string | null): string {
  if (!resolved.at) return `→${resolved.ref} (no provider found)`;
  const where = `${resolved.at.node} › ${resolved.at.path.join('.')}`;
  const byLang = resolved.value;
  if (typeof byLang === 'object' && byLang !== null && !Array.isArray(byLang)) {
    const langs = Object.keys(byLang);
    const original = (byLang as Record<string, unknown>)[defaultLanguage ?? langs[0] ?? ''];
    return `→${resolved.ref} ${typeof original === 'string' ? clip(original) : short(original)} [${langs.join(' ')}] @ ${where}`;
  }
  return `→${resolved.ref} ${short(byLang)} @ ${where}`;
}

/**
 * The page as lines: a block a line, indented by depth — its id (what operations name), what it
 * is, its slot when not the default, and its settings in short; a reference shows the words it
 * leads to, the languages it has them in, and the node and path they are kept at.
 */
export function outlineOf(page: IPageDoc): string {
  const parents = parentsOf(page);
  const lines: string[] = [];
  const meta = page.meta ? Object.entries(page.meta).filter(([key]) => key !== 'i18n').map(([key, value]) => `${key}=${short(value)}`) : [];
  lines.push(`route ${page.pattern}${meta.length ? ` · meta ${meta.join(' ')}` : ''}${page.meta?.i18n ? ` · meta.i18n [${Object.keys(page.meta.i18n).join(' ')}]` : ''}`);
  // a prefab's open fields: what each placement sets for itself
  if (page.fields?.length) lines.push(`open fields ${page.fields.map((f) => `${f.node}.${f.setting} "${f.label}"`).join('  ')}`);
  const walk = (node: IBlueprintNodeDoc, depth: number) => {
    const settings = Object.entries(node.settings ?? {}).map(([key, value]) => {
      if (isRef(value)) {
        const resolved = resolveRef(page, parents, node.id, key, value.$ref);
        const provider = resolved.at ? findNodeDoc(page, resolved.at.node) : null;
        const lang = typeof provider?.settings?.defaultLanguage === 'string' ? provider.settings.defaultLanguage : null;
        return `${key}${shortRef(resolved, lang)}`;
      }
      return `${key}=${short(value)}`;
    });
    lines.push(`${'  '.repeat(depth)}${node.id}  ${blockOf(node.reference)}${node.slot && node.slot !== 'default' ? `  slot=${node.slot}` : ''}${settings.length ? `  ${settings.join('  ')}` : ''}`);
    for (const child of node.children ?? []) walk(child, depth + 1);
  };
  walk(page, 0);
  return lines.join('\n');
}

/** a block of a page as a list names it: where it is and what it is, its settings left out (read_node gives them) */
export interface IPageNode {
  readonly id: string;
  /** the tile, short: `mosetta-ui/heading`, `prefab site/header` */
  readonly block: string;
  /** the tile's full id, as an `insert` or a `reference` op takes it */
  readonly reference: string;
  /** null for the page's root */
  readonly parent: string | null;
  readonly slot?: string;
  readonly depth: number;
  /** what it shows in a few words — its first words, its title — where it has them */
  readonly label?: string;
}

/** the first words of a block's settings: its text, its title, its name — what a person would call it by */
function labelOf(node: IBlueprintNodeDoc): string | undefined {
  const settings = node.settings ?? {};
  for (const key of ['title', 'text', 'name', 'label', 'heading', 'alt', 'href']) {
    const value = settings[key];
    if (typeof value === 'string' && value.trim()) {
      const words = value.trim().replace(/\s+/g, ' ');
      return words.length > 48 ? `${words.slice(0, 47)}…` : words;
    }
  }
  return undefined;
}

/** every block of a page in order, as data — ids, tiles, places, a label each — for finding and changing them */
export function nodesOf(page: IPageDoc): IPageNode[] {
  const nodes: IPageNode[] = [];
  const walk = (node: IBlueprintNodeDoc, parent: string | null, depth: number) => {
    const label = labelOf(node);
    nodes.push({
      id: node.id,
      block: blockOf(node.reference),
      reference: node.reference,
      parent,
      ...(node.slot && node.slot !== 'default' ? { slot: node.slot } : {}),
      depth,
      ...(label ? { label } : {}),
    });
    for (const child of node.children ?? []) walk(child, node.id, depth + 1);
  };
  walk(page, null, 0);
  return nodes;
}

/** one block whole — its subtree as stored — with every reference in its own settings resolved */
export function branchOf(page: IPageDoc, id: string): { node: IBlueprintNodeDoc; refs: IResolvedRef[] } {
  const node = findNodeDoc(page, id);
  if (!node) throw new McpToolError(`no block ${id} on this page`);
  const parents = parentsOf(page);
  const refs = Object.entries(node.settings ?? {}).filter(([, value]) => isRef(value))
    .map(([key, value]) => resolveRef(page, parents, id, key, (value as { $ref: string }).$ref));
  return { node, refs };
}

export const countBlocks = (node: IBlueprintNodeDoc): number => 1 + (node.children ?? []).reduce((n, child) => n + countBlocks(child), 0);

// ---- operations ----

export type TEditOp
  = | { readonly op: 'set'; readonly node: string; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly node: string; readonly path: readonly string[] }
  | { readonly op: 'insert'; readonly parent: string; readonly block: Record<string, unknown>; readonly slot?: string; readonly index?: number }
  | { readonly op: 'remove'; readonly node: string }
  | { readonly op: 'move'; readonly node: string; readonly parent: string; readonly slot?: string; readonly index?: number }
  | { readonly op: 'meta'; readonly meta: Record<string, unknown> }
  | { readonly op: 'route'; readonly pattern: string }
  | { readonly op: 'upgrade'; readonly palette: string; readonly version: string };

const REFERENCE_RE = /^_ns_[A-Za-z0-9._-]+_t_[a-z][A-Za-z0-9]*_n_[A-Za-z0-9._-]+_v_[A-Za-z0-9_]+$/;
const OPS_MAX = 50;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function pathOf(raw: unknown, at: string): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 12 || !raw.every((p) => typeof p === 'string' && p.length > 0)) {
    throw new McpToolError(`${at}: path is a list of setting keys, e.g. ["text"] or ["values", "t51"]`);
  }
  return raw as string[];
}

/** `settings` with the value at `path` replaced (undefined — removed); objects on the way are copied */
function setIn(settings: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
  const [key, ...rest] = path;
  const next = { ...settings };
  if (!rest.length) {
    if (value === undefined) delete next[key];
    else next[key] = value;
    return next;
  }
  const inner = isPlainObject(settings[key]) && !isRef(settings[key]) ? settings[key] : {};
  next[key] = setIn(inner, rest, value);
  return next;
}

/** the page with one node's settings replaced */
function withSettings(page: IPageDoc, id: string, settings: Record<string, unknown>): IPageDoc {
  const swap = (node: IBlueprintNodeDoc): IBlueprintNodeDoc => {
    if (node.id === id) {
      const { settings: _old, ...bare } = node;
      return Object.keys(settings).length ? { ...bare, settings } : bare;
    }
    if (!node.children?.length) return node;
    return { ...node, children: node.children.map(swap) };
  };
  return swap(page) as IPageDoc;
}

/** the page with one node's reference replaced — another version of its tile, or another tile */
function withReference(page: IPageDoc, id: string, reference: string): IPageDoc {
  const swap = (node: IBlueprintNodeDoc): IBlueprintNodeDoc => {
    if (node.id === id) return { ...node, reference };
    if (!node.children?.length) return node;
    return { ...node, children: node.children.map(swap) };
  };
  return swap(page) as IPageDoc;
}

/** a tile's full id with its version, as a block names it */
const TILE_REFERENCE_RE = /^_ns_[a-z0-9-]+_t_[a-z]+_n_[A-Za-z0-9]+_v_\d+(_\d+)*$/;

const ids = (node: IBlueprintNodeDoc, into: Set<string>): Set<string> => {
  into.add(node.id);
  for (const child of node.children ?? []) ids(child, into);
  return into;
};

/** a block as it goes into the page: its reference checked, its ids its own — given ones kept, missing ones made */
function blockToInsert(raw: Record<string, unknown>, page: IPageDoc, at: string): IBlueprintNodeDoc {
  const taken = ids(page, new Set());
  const fresh = (): string => {
    // the editor's own naming (`node-<n>`), past every id taken so far
    let max = 0;
    for (const name of taken) max = Math.max(max, Number(/^node-(\d+)$/.exec(name)?.[1] ?? 0));
    const id = `node-${max + 1}`;
    taken.add(id);
    return id;
  };
  const make = (value: unknown, where: string): IBlueprintNodeDoc => {
    if (!isPlainObject(value)) throw new McpToolError(`${where}: a block is {reference, settings?, slot?, children?, id?}`);
    if (typeof value.reference !== 'string' || !REFERENCE_RE.test(value.reference)) throw new McpToolError(`${where}: reference — a block reference from list_blocks`);
    let id: string;
    if (value.id === undefined) id = fresh();
    else if (typeof value.id !== 'string' || !value.id || taken.has(value.id)) throw new McpToolError(`${where}: id ${JSON.stringify(value.id)} is taken on this page, or not a name`);
    else {
      id = value.id;
      taken.add(id);
    }
    if (value.settings !== undefined && !isPlainObject(value.settings)) throw new McpToolError(`${where}: settings is an object`);
    if (value.slot !== undefined && (typeof value.slot !== 'string' || !value.slot)) throw new McpToolError(`${where}: slot is a name`);
    if (value.children !== undefined && !Array.isArray(value.children)) throw new McpToolError(`${where}: children is a list of blocks`);
    return {
      id,
      reference: value.reference,
      ...(value.slot ? { slot: value.slot } : {}),
      ...(value.settings ? { settings: value.settings } : {}),
      children: ((value.children ?? []) as unknown[]).map((child, i) => make(child, `${where}.children[${i}]`)),
    };
  };
  return make(raw, at);
}

/** a new tree's blocks under `holder` (its root), ids made where not given — unique in the tree */
export function newBlocks(raw: unknown, holder: IPageDoc, at: string): IBlueprintNodeDoc[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new McpToolError(`${at}: a list of blocks`);
  let tree = holder;
  for (const [i, value] of raw.entries()) {
    if (!isPlainObject(value)) throw new McpToolError(`${at}[${i}]: a block is {reference, settings?, slot?, children?, id?}`);
    tree = { ...tree, children: [...(tree.children ?? []), blockToInsert(value, tree, `${at}[${i}]`)] };
  }
  return tree.children ?? [];
}

/** as the content store takes them (schemas.ts prefabField) */
const SETTING_NAME_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const FIELDS_MAX = 50;
const LABEL_MAX = 100;

/**
 * A prefab's OPEN FIELDS: the settings every placement sets for itself — a block of the prefab by
 * its id, one of its settings, and what the placement's form calls it.
 */
export function fieldsOf(raw: unknown, prefab: IPageDoc, at: string): IPrefabField[] {
  if (!Array.isArray(raw)) throw new McpToolError(`${at}: a list of {node, setting, label?}`);
  if (raw.length > FIELDS_MAX) throw new McpToolError(`${at}: at most ${FIELDS_MAX}`);
  const seen = new Set<string>();
  return raw.map((field: unknown, i) => {
    const where = `${at}[${i}]`;
    if (!isPlainObject(field)) throw new McpToolError(`${where}: a field is {node, setting, label?}`);
    const node = typeof field.node === 'string' ? findNodeDoc(prefab, field.node) : null;
    if (!node) throw new McpToolError(`${where}: no block ${String(field.node)} in this prefab`);
    if (node.id === prefab.id) throw new McpToolError(`${where}: the prefab's root is not placed — name a block inside it`);
    if (typeof field.setting !== 'string' || !SETTING_NAME_RE.test(field.setting)) throw new McpToolError(`${where}: setting — the name of one of the block's settings, as describe_block lists them`);
    if (field.label !== undefined && (typeof field.label !== 'string' || !field.label.trim() || field.label.trim().length > LABEL_MAX)) throw new McpToolError(`${where}: label — what a placement's form calls it, up to ${LABEL_MAX} characters`);
    const key = `${node.id}.${field.setting}`;
    if (seen.has(key)) throw new McpToolError(`${where}: ${key} is named twice`);
    seen.add(key);
    return { node: node.id, setting: field.setting, label: typeof field.label === 'string' ? field.label.trim() : field.setting };
  });
}

const indexOf = (raw: unknown, at: string): number | undefined => {
  if (raw === undefined) return undefined;
  if (!Number.isInteger(raw) || (raw as number) < 0) throw new McpToolError(`${at}: index is a position from 0`);
  return raw as number;
};

const nodeOf = (page: IPageDoc, raw: unknown, at: string): IBlueprintNodeDoc => {
  const node = typeof raw === 'string' ? findNodeDoc(page, raw) : null;
  if (!node) throw new McpToolError(`${at}: no block ${String(raw)} on this page`);
  return node;
};

export interface IEditResult {
  readonly page: IPageDoc;
  /** what each operation did, in order */
  readonly done: readonly string[];
}

/**
 * The operations applied in order to the draft's page, all or none, as ONE step of its history —
 * the workbench's Undo takes the whole edit back. Each names blocks by their ids as the outline
 * shows them; a failure names the operation and changes nothing.
 */
export function applyEdits(stored: IPageDoc, rawOps: unknown, kind: 'pages' | 'prefabs' = 'pages'): IEditResult {
  if (!Array.isArray(rawOps) || !rawOps.length) throw new McpToolError('ops: a list of operations');
  if (rawOps.length > OPS_MAX) throw new McpToolError(`ops: at most ${OPS_MAX} in one edit`);
  let page = stored;
  const done: string[] = [];
  let first: IPageAction | null = null;
  rawOps.forEach((raw, i) => {
    const at = `ops[${i}]`;
    if (!isPlainObject(raw)) throw new McpToolError(`${at}: an operation is an object with "op"`);
    let action: IPageAction;
    switch (raw.op) {
      case 'set':
      case 'unset': {
        const node = nodeOf(page, raw.node, at);
        const path = pathOf(raw.path, at);
        if (raw.op === 'set' && raw.value === undefined) throw new McpToolError(`${at}: value is required (unset removes)`);
        page = withSettings(page, node.id, setIn(node.settings ?? {}, path, raw.op === 'set' ? raw.value : undefined));
        action = { type: 'settings', nodeId: node.id };
        done.push(`${raw.op} ${node.id} › ${path.join('.')}`);
        break;
      }
      case 'insert': {
        const parent = nodeOf(page, raw.parent, at);
        if (!isPlainObject(raw.block)) throw new McpToolError(`${at}: block — the block to insert`);
        const { slot: own, ...block } = blockToInsert(raw.block, page, `${at}.block`);
        const index = indexOf(raw.index, at);
        const slot = typeof raw.slot === 'string' && raw.slot ? raw.slot : own ?? 'default';
        page = insertChildInDoc(page, parent.id, block, index === undefined && slot === 'default' ? undefined : { slot, index: index ?? Number.MAX_SAFE_INTEGER });
        action = { type: 'insert', nodeId: block.id, reference: block.reference };
        done.push(`insert ${block.id} into ${parent.id}`);
        break;
      }
      case 'remove': {
        const node = nodeOf(page, raw.node, at);
        if (node.id === page.id) throw new McpToolError(`${at}: the root is the page itself`);
        page = removeNodeFromDoc(page, node.id);
        action = { type: 'remove', nodeId: node.id };
        done.push(`remove ${node.id}`);
        break;
      }
      case 'move': {
        const node = nodeOf(page, raw.node, at);
        const parent = nodeOf(page, raw.parent, at);
        const slot = typeof raw.slot === 'string' && raw.slot ? raw.slot : 'default';
        const moved = moveNodeInDoc(page, node.id, parent.id, slot, indexOf(raw.index, at) ?? Number.MAX_SAFE_INTEGER);
        if (!moved) throw new McpToolError(`${at}: ${node.id} cannot go there (the root, into itself, or where it already is)`);
        page = moved;
        action = { type: 'move', nodeId: node.id };
        done.push(`move ${node.id} into ${parent.id}`);
        break;
      }
      case 'upgrade': {
        // every block of a tile palette on the page, at another of its versions — a release taken in one step
        const palette = typeof raw.palette === 'string' ? raw.palette.trim() : '';
        const version = typeof raw.version === 'string' ? raw.version.trim() : '';
        if (!/^[a-z0-9-]+$/.test(palette)) throw new McpToolError(`${at}: palette — the tile palette's name, as the references spell it (mosetta-ui, landing)`);
        if (!/^\d+\.\d+\.\d+$/.test(version)) throw new McpToolError(`${at}: version — the palette's version to take, x.y.z`);
        const moved: string[] = [];
        const lift = (node: IBlueprintNodeDoc): IBlueprintNodeDoc => {
          const parts = node.id === page.id ? null : referenceParts(node.reference);
          const next = parts && parts.namespace === palette && parts.version !== version
            ? `_ns_${parts.namespace}_t_${parts.type}_n_${parts.name}_v_${version.replace(/\./g, '_')}`
            : null;
          if (next) moved.push(node.id);
          const children = node.children?.length ? node.children.map(lift) : node.children;
          return next || children !== node.children ? { ...node, ...(next ? { reference: next } : {}), ...(children ? { children } : {}) } : node;
        };
        page = lift(page) as IPageDoc;
        if (!moved.length) throw new McpToolError(`${at}: no block of ${palette} on the page is at another version than ${version}`);
        action = { type: 'settings', nodeId: page.id };
        done.push(`upgrade ${palette} → ${version}: ${moved.join(', ')}`);
        break;
      }
      case 'reference': {
        const node = nodeOf(page, raw.node, at);
        if (node.id === page.id) throw new McpToolError(`${at}: the root's tile is the page's own — change it in the workbench`);
        if (typeof raw.reference !== 'string' || !TILE_REFERENCE_RE.test(raw.reference)) throw new McpToolError(`${at}: reference — a tile's full id with its version, as list_blocks names it`);
        page = withReference(page, node.id, raw.reference);
        action = { type: 'settings', nodeId: node.id };
        done.push(`reference ${node.id} → ${raw.reference}`);
        break;
      }
      case 'meta': {
        if (!isPlainObject(raw.meta)) throw new McpToolError(`${at}: meta — the fields to change; null removes one`);
        const meta: Record<string, unknown> = { ...page.meta };
        for (const [key, value] of Object.entries(raw.meta)) {
          if (value === null) delete meta[key];
          else meta[key] = value;
        }
        const { meta: _old, ...bare } = page;
        page = (Object.keys(meta).length ? { ...bare, meta } : bare);
        action = { type: 'settings', nodeId: page.id };
        done.push(`meta ${Object.keys(raw.meta).join(', ')}`);
        break;
      }
      case 'fields': {
        if (kind !== 'prefabs') throw new McpToolError(`${at}: a page has no open fields — a prefab has`);
        const fields = fieldsOf(raw.fields, page, `${at}.fields`);
        const { fields: _old, ...bare } = page;
        page = fields.length ? { ...bare, fields } : bare;
        action = { type: 'settings', nodeId: page.id };
        done.push(`fields ${fields.map((f) => `${f.node}.${f.setting}`).join(', ') || 'none'}`);
        break;
      }
      case 'ssr': {
        // whether the server renders — the editor's "server render" box: on the page's root it
        // decides for the page (its words in its HTML, for search engines and links to a part of
        // it), false on a block leaves its branch to the browser; null — the block says nothing
        const node = raw.node === undefined ? page : nodeOf(page, raw.node, at);
        if (raw.value !== true && raw.value !== false && raw.value !== null) throw new McpToolError(`${at}: value — true, false, or null (the block says nothing)`);
        page = setNodeSsrInDoc(page, node.id, raw.value === null ? undefined : raw.value);
        action = { type: 'ssr', nodeId: node.id };
        done.push(`ssr ${node.id} ${String(raw.value)}`);
        break;
      }
      case 'route': {
        if (kind === 'prefabs') throw new McpToolError(`${at}: a prefab has no route — it is placed on pages`);
        if (typeof raw.pattern !== 'string' || !/^\/[^\s#]*$/.test(raw.pattern)) throw new McpToolError(`${at}: pattern — a route starting with /`);
        page = { ...page, pattern: raw.pattern };
        action = { type: 'settings', nodeId: page.id };
        done.push(`route ${raw.pattern}`);
        break;
      }
      default:
        throw new McpToolError(`${at}: op is one of set, unset, insert, remove, move, reference, upgrade, meta, route, ssr, fields`);
    }
    first ??= action;
  });
  // an open field of a block no longer there goes with it
  const gone = (page.fields ?? []).filter((f) => !findNodeDoc(page, f.node));
  if (gone.length) {
    const fields = (page.fields ?? []).filter((f) => !gone.includes(f));
    const { fields: _old, ...bare } = page;
    page = fields.length ? { ...bare, fields } : bare;
    done.push(`fields dropped with their blocks: ${gone.map((f) => `${f.node}.${f.setting}`).join(', ')}`);
  }
  return { page: recordAction(stored, first!, page), done };
}

/** a whole new page over the stored draft, as one step of its history (the workbench can undo it) */
export const replacedPage = (stored: IPageDoc, next: IPageDoc): IPageDoc => recordAction(stored, { type: 'settings', nodeId: stored.id }, next);
