import { parseBlueprintRef } from '@mosetta/core/naming';
import type { IBlueprintNodeDoc, IPageDoc, IPrefabField } from './model';
import { PageTreeOps } from './editingTree';
import { isRefValue, PageEditError } from './pageOutline';

const SETTING_NAME_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const FIELDS_MAX = 50;
const LABEL_MAX = 100;

export const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function pathOf(raw: unknown, at: string): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 12 || !raw.every((p) => typeof p === 'string' && p.length > 0)) {
    throw new PageEditError(`${at}: path is a list of setting keys, e.g. ["text"] or ["values", "t51"]`);
  }
  return raw as string[];
}

export function setIn(settings: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
  const [key, ...rest] = path;
  const next = { ...settings };
  if (!rest.length) {
    if (value === undefined) delete next[key];
    else next[key] = value;
    return next;
  }
  const inner = isPlainObject(settings[key]) && !isRefValue(settings[key]) ? settings[key] : {};
  next[key] = setIn(inner, rest, value);
  return next;
}

export function withSettings(page: IPageDoc, id: string, settings: Record<string, unknown>): IPageDoc {
  return PageTreeOps.transformNode(page, id, (node) => {
    const { settings: _old, ...bare } = node;
    return Object.keys(settings).length ? { ...bare, settings } : bare;
  }) as IPageDoc;
}

export function withReference(page: IPageDoc, id: string, reference: string): IPageDoc {
  return PageTreeOps.transformNode(page, id, (node) => ({ ...node, reference })) as IPageDoc;
}

export const indexOf = (raw: unknown, at: string): number | undefined => {
  if (raw === undefined) return undefined;
  if (!Number.isInteger(raw) || (raw as number) < 0) throw new PageEditError(`${at}: index is a position from 0`);
  return raw as number;
};

export const nodeOf = (page: IPageDoc, raw: unknown, at: string): IBlueprintNodeDoc => {
  const node = typeof raw === 'string' ? PageTreeOps.findNode(page, raw) : null;
  if (!node) throw new PageEditError(`${at}: no block ${String(raw)} on this page`);
  return node;
};

const collectIds = (node: IBlueprintNodeDoc, into: Set<string>): Set<string> => {
  into.add(node.id);
  for (const child of node.children ?? []) collectIds(child, into);
  return into;
};

function claimBlockId(rawId: unknown, taken: Set<string>, where: string): string {
  if (rawId === undefined) {
    let max = 0;
    for (const name of taken) max = Math.max(max, Number(/^node-(\d+)$/.exec(name)?.[1] ?? 0));
    const id = `node-${max + 1}`;
    taken.add(id);
    return id;
  }
  if (typeof rawId !== 'string' || !rawId || taken.has(rawId)) {
    throw new PageEditError(`${where}: id ${JSON.stringify(rawId)} is taken on this page, or not a name`);
  }
  taken.add(rawId);
  return rawId;
}

function validBlockReference(raw: unknown, where: string): string {
  const parsed = typeof raw === 'string' ? parseBlueprintRef(raw) : null;
  if (!parsed || parsed.facet === 'distribution' || (parsed.version === 'live' && parsed.facet !== 'prefab')) {
    throw new PageEditError(`${where}: reference — a block reference from list_blocks`);
  }
  return raw as string;
}

function buildBlockNode(value: unknown, taken: Set<string>, where: string): IBlueprintNodeDoc {
  if (!isPlainObject(value)) throw new PageEditError(`${where}: a block is {reference, settings?, slot?, children?, id?}`);
  const reference = validBlockReference(value.reference, where);
  const id = claimBlockId(value.id, taken, where);
  if (value.settings !== undefined && !isPlainObject(value.settings)) throw new PageEditError(`${where}: settings is an object`);
  if (value.slot !== undefined && (typeof value.slot !== 'string' || !value.slot)) throw new PageEditError(`${where}: slot is a name`);
  if (value.children !== undefined && !Array.isArray(value.children)) throw new PageEditError(`${where}: children is a list of blocks`);
  return {
    id,
    reference,
    ...(value.slot ? { slot: value.slot } : {}),
    ...(value.settings ? { settings: value.settings } : {}),
    children: ((value.children ?? []) as unknown[]).map((child, i) => buildBlockNode(child, taken, `${where}.children[${i}]`)),
  };
}

export function blockToInsert(raw: Record<string, unknown>, page: IPageDoc, at: string): IBlueprintNodeDoc {
  return buildBlockNode(raw, collectIds(page, new Set()), at);
}

export function buildNewBlocks(raw: unknown, holder: IPageDoc, at: string): IBlueprintNodeDoc[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new PageEditError(`${at}: a list of blocks`);
  let tree = holder;
  for (const [i, value] of raw.entries()) {
    if (!isPlainObject(value)) throw new PageEditError(`${at}[${i}]: a block is {reference, settings?, slot?, children?, id?}`);
    tree = { ...tree, children: [...(tree.children ?? []), blockToInsert(value, tree, `${at}[${i}]`)] };
  }
  return tree.children ?? [];
}

export function parsePrefabFields(raw: unknown, prefab: IPageDoc, at: string): IPrefabField[] {
  if (!Array.isArray(raw)) throw new PageEditError(`${at}: a list of {node, setting, label?}`);
  if (raw.length > FIELDS_MAX) throw new PageEditError(`${at}: at most ${FIELDS_MAX}`);
  const seen = new Set<string>();
  return raw.map((field: unknown, i) => {
    const where = `${at}[${i}]`;
    if (!isPlainObject(field)) throw new PageEditError(`${where}: a field is {node, setting, label?}`);
    const node = typeof field.node === 'string' ? PageTreeOps.findNode(prefab, field.node) : null;
    if (!node) throw new PageEditError(`${where}: no block ${String(field.node)} in this prefab`);
    if (node.id === prefab.id) throw new PageEditError(`${where}: the prefab's root is not placed — name a block inside it`);
    if (typeof field.setting !== 'string' || !SETTING_NAME_RE.test(field.setting)) {
      throw new PageEditError(`${where}: setting — the name of one of the block's settings, as describe_block lists them`);
    }
    if (field.label !== undefined && (typeof field.label !== 'string' || !field.label.trim() || field.label.trim().length > LABEL_MAX)) {
      throw new PageEditError(`${where}: label — what a placement's form calls it, up to ${LABEL_MAX} characters`);
    }
    const key = `${node.id}.${field.setting}`;
    if (seen.has(key)) throw new PageEditError(`${where}: ${key} is named twice`);
    seen.add(key);
    return { node: node.id, setting: field.setting, label: typeof field.label === 'string' ? field.label.trim() : field.setting };
  });
}
