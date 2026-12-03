import { formatBlueprintRef, formatTileId, isValidPackageName, parseBlueprintRef, parseTileId } from '@mosetta/core/naming';
import type { IBlueprintNodeDoc, IPageAction, IPageDoc, IPrefabField } from './model';
import { PageTreeOps } from './editingTree';
import {
  blockToInsert,
  buildNewBlocks,
  indexOf,
  isPlainObject,
  nodeOf,
  parsePrefabFields,
  pathOf,
  setIn,
  withReference,
  withSettings,
} from './pageEditBlocks';
import { PageEditError } from './pageOutline';

export type TEditOp
  = | { readonly op: 'set'; readonly node: string; readonly path: readonly string[]; readonly value: unknown }
    | { readonly op: 'unset'; readonly node: string; readonly path: readonly string[] }
    | { readonly op: 'insert'; readonly parent: string; readonly block: Record<string, unknown>; readonly slot?: string; readonly index?: number }
    | { readonly op: 'remove'; readonly node: string }
    | { readonly op: 'move'; readonly node: string; readonly parent: string; readonly slot?: string; readonly index?: number }
    | { readonly op: 'meta'; readonly meta: Record<string, unknown> }
    | { readonly op: 'route'; readonly pattern: string }
    | { readonly op: 'upgrade'; readonly palette: string; readonly version: string };

export interface IEditResult {
  readonly page: IPageDoc;
  /** what each operation did, in order */
  readonly done: readonly string[];
}

const OPS_MAX = 50;

interface IOpStep {
  readonly page: IPageDoc;
  readonly action: IPageAction;
  readonly note: string;
}

interface IOpContext {
  readonly page: IPageDoc;
  readonly raw: Record<string, unknown>;
  readonly at: string;
  readonly kind: 'pages' | 'prefabs';
}

function applySetOrUnset({ page, raw, at }: IOpContext): IOpStep {
  const node = nodeOf(page, raw.node, at);
  const path = pathOf(raw.path, at);
  if (raw.op === 'set' && raw.value === undefined) throw new PageEditError(`${at}: value is required (unset removes)`);
  const next = withSettings(page, node.id, setIn(node.settings ?? {}, path, raw.op === 'set' ? raw.value : undefined));
  return { page: next, action: { type: 'settings', nodeId: node.id }, note: `${String(raw.op)} ${node.id} › ${path.join('.')}` };
}

function applyInsert({ page, raw, at }: IOpContext): IOpStep {
  const parent = nodeOf(page, raw.parent, at);
  if (!isPlainObject(raw.block)) throw new PageEditError(`${at}: block — the block to insert`);
  const { slot: own, ...block } = blockToInsert(raw.block, page, `${at}.block`);
  const index = indexOf(raw.index, at);
  const slot = typeof raw.slot === 'string' && raw.slot ? raw.slot : own ?? 'default';
  const placement = index === undefined && slot === 'default' ? undefined : { slot, index: index ?? Number.MAX_SAFE_INTEGER };
  const next = PageTreeOps.insertChild(page, parent.id, { child: block, at: placement });
  return { page: next, action: { type: 'insert', nodeId: block.id, reference: block.reference }, note: `insert ${block.id} into ${parent.id}` };
}

function applyRemove({ page, raw, at }: IOpContext): IOpStep {
  const node = nodeOf(page, raw.node, at);
  if (node.id === page.id) throw new PageEditError(`${at}: the root is the page itself`);
  return { page: PageTreeOps.removeNode(page, node.id), action: { type: 'remove', nodeId: node.id }, note: `remove ${node.id}` };
}

function applyMove({ page, raw, at }: IOpContext): IOpStep {
  const node = nodeOf(page, raw.node, at);
  const parent = nodeOf(page, raw.parent, at);
  const slot = typeof raw.slot === 'string' && raw.slot ? raw.slot : 'default';
  const moved = PageTreeOps.moveNode({ doc: page, id: node.id, parentId: parent.id, slot, index: indexOf(raw.index, at) ?? Number.MAX_SAFE_INTEGER });
  if (!moved) throw new PageEditError(`${at}: ${node.id} cannot go there (the root, into itself, or where it already is)`);
  return { page: moved, action: { type: 'move', nodeId: node.id }, note: `move ${node.id} into ${parent.id}` };
}

function upgradedReference(reference: string, palette: string, version: string): string | null {
  const parsed = parseBlueprintRef(reference);
  if (!parsed || parsed.pkg !== palette || parsed.version === 'live') return null;
  if (parsed.facet === 'prefab' || parsed.facet === 'distribution' || parsed.version === version) return null;
  return parseTileId(reference)
    ? formatTileId({ ...parsed, version })
    : formatBlueprintRef({ ...parsed, version });
}

function applyUpgrade({ page, raw, at }: IOpContext): IOpStep {
  const palette = typeof raw.palette === 'string' ? raw.palette.trim() : '';
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!isValidPackageName(palette)) throw new PageEditError(`${at}: palette — the tile palette's package name (@scope/pkg or pkg)`);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new PageEditError(`${at}: version — the palette's version to take, x.y.z`);
  const moved: string[] = [];
  const lift = (node: IBlueprintNodeDoc): IBlueprintNodeDoc => {
    const next = node.id === page.id ? null : upgradedReference(node.reference, palette, version);
    if (next) moved.push(node.id);
    const children = node.children?.length ? node.children.map(lift) : node.children;
    return next || children !== node.children ? { ...node, ...(next ? { reference: next } : {}), ...(children ? { children } : {}) } : node;
  };
  const nextPage = lift(page) as IPageDoc;
  if (!moved.length) throw new PageEditError(`${at}: no block of ${palette} on the page is at another version than ${version}`);
  return { page: nextPage, action: { type: 'settings', nodeId: page.id }, note: `upgrade ${palette} → ${version}: ${moved.join(', ')}` };
}

function applyReference({ page, raw, at }: IOpContext): IOpStep {
  const node = nodeOf(page, raw.node, at);
  if (node.id === page.id) throw new PageEditError(`${at}: the root's tile is the page's own — change it in the workbench`);
  const parsed = typeof raw.reference === 'string' ? parseBlueprintRef(raw.reference) : null;
  if (!parsed || parsed.facet === 'distribution' || (parsed.version === 'live' && parsed.facet !== 'prefab')) {
    throw new PageEditError(`${at}: reference — a tile's full id with its version, as list_blocks names it`);
  }
  return { page: withReference(page, node.id, raw.reference as string), action: { type: 'settings', nodeId: node.id }, note: `reference ${node.id} → ${raw.reference as string}` };
}

function applyMeta({ page, raw, at }: IOpContext): IOpStep {
  if (!isPlainObject(raw.meta)) throw new PageEditError(`${at}: meta — the fields to change; null removes one`);
  const meta: Record<string, unknown> = { ...page.meta };
  for (const [key, value] of Object.entries(raw.meta)) {
    if (value === null) delete meta[key];
    else meta[key] = value;
  }
  const { meta: _old, ...bare } = page;
  const next = Object.keys(meta).length ? { ...bare, meta } : bare;
  return { page: next, action: { type: 'settings', nodeId: page.id }, note: `meta ${Object.keys(raw.meta).join(', ')}` };
}

function applyFields({ page, raw, at, kind }: IOpContext): IOpStep {
  if (kind !== 'prefabs') throw new PageEditError(`${at}: a page has no open fields — a prefab has`);
  const fields = parsePrefabFields(raw.fields, page, `${at}.fields`);
  const { fields: _old, ...bare } = page;
  const next = fields.length ? { ...bare, fields } : bare;
  return { page: next, action: { type: 'settings', nodeId: page.id }, note: `fields ${fields.map((f) => `${f.node}.${f.setting}`).join(', ') || 'none'}` };
}

function applySsr({ page, raw, at }: IOpContext): IOpStep {
  const node = raw.node === undefined ? page : nodeOf(page, raw.node, at);
  if (raw.value !== true && raw.value !== false && raw.value !== null) {
    throw new PageEditError(`${at}: value — true, false, or null (the block says nothing)`);
  }
  const next = PageTreeOps.setNodeSsr(page, node.id, raw.value === null ? undefined : raw.value);
  return { page: next, action: { type: 'ssr', nodeId: node.id }, note: `ssr ${node.id} ${String(raw.value)}` };
}

function applyRoute({ page, raw, at, kind }: IOpContext): IOpStep {
  if (kind === 'prefabs') throw new PageEditError(`${at}: a prefab has no route — it is placed on pages`);
  if (typeof raw.pattern !== 'string' || !/^\/[^\s#]*$/.test(raw.pattern)) throw new PageEditError(`${at}: pattern — a route starting with /`);
  return { page: { ...page, pattern: raw.pattern }, action: { type: 'settings', nodeId: page.id }, note: `route ${raw.pattern}` };
}

const OP_HANDLERS: Readonly<Record<string, (ctx: IOpContext) => IOpStep>> = {
  set: applySetOrUnset,
  unset: applySetOrUnset,
  insert: applyInsert,
  remove: applyRemove,
  move: applyMove,
  upgrade: applyUpgrade,
  reference: applyReference,
  meta: applyMeta,
  fields: applyFields,
  ssr: applySsr,
  route: applyRoute,
};

/** Validates and applies batched assistant page-edit operations as a single undoable history step. */
export class PageEditEngine {
  static newBlocks(raw: unknown, holder: IPageDoc, at: string): IBlueprintNodeDoc[] {
    return buildNewBlocks(raw, holder, at);
  }

  static fieldsOf(raw: unknown, prefab: IPageDoc, at: string): IPrefabField[] {
    return parsePrefabFields(raw, prefab, at);
  }

  static applyEdits(stored: IPageDoc, rawOps: unknown, kind: 'pages' | 'prefabs' = 'pages'): IEditResult {
    if (!Array.isArray(rawOps) || !rawOps.length) throw new PageEditError('ops: a list of operations');
    if (rawOps.length > OPS_MAX) throw new PageEditError(`ops: at most ${OPS_MAX} in one edit`);
    let page = stored;
    const done: string[] = [];
    let first: IPageAction | null = null;
    rawOps.forEach((raw, i) => {
      const at = `ops[${i}]`;
      if (!isPlainObject(raw)) throw new PageEditError(`${at}: an operation is an object with "op"`);
      const handler = typeof raw.op === 'string' ? OP_HANDLERS[raw.op] : undefined;
      if (!handler) throw new PageEditError(`${at}: op is one of set, unset, insert, remove, move, reference, upgrade, meta, route, ssr, fields`);
      const step = handler({ page, raw, at, kind });
      page = step.page;
      done.push(step.note);
      first ??= step.action;
    });
    const gone = (page.fields ?? []).filter((f) => !PageTreeOps.findNode(page, f.node));
    if (gone.length) {
      const fields = (page.fields ?? []).filter((f) => !gone.includes(f));
      const { fields: _old, ...bare } = page;
      page = fields.length ? { ...bare, fields } : bare;
      done.push(`fields dropped with their blocks: ${gone.map((f) => `${f.node}.${f.setting}`).join(', ')}`);
    }
    return { page: PageTreeOps.recordAction(stored, first!, page), done };
  }

  static replacedPage(stored: IPageDoc, next: IPageDoc): IPageDoc {
    return PageTreeOps.recordAction(stored, { type: 'settings', nodeId: stored.id }, next);
  }
}
