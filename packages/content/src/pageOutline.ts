import { ContentBaseError } from './errors';
import type { IBlueprintNodeDoc, IPageDoc } from './model';
import { PageTreeOps } from './editingTree';

/**
 * A change an assistant asked for that cannot be made as asked — said back to it as the tool's
 * answer (what was wrong, and how to ask), never a failure of the site.
 */
export class PageEditError extends ContentBaseError {
  constructor(message: string, details?: unknown) {
    super({
      appErrorType: 'PAGE_EDIT_ERROR',
      message,
      status: 400,
      exposure: 'public',
      details: details as Readonly<Record<string, unknown>> | undefined,
    });
  }
}

export interface IResolvedRef {
  /** the setting holding the reference */
  readonly setting: string;
  readonly ref: string;
  /** where the value is kept: a node, and the path in its settings; null — no provider found */
  readonly at: { readonly node: string; readonly path: readonly string[] } | null;
  readonly value: unknown;
}

/** a block of a page as a list names it: where it is and what it is, its settings left out */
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

const TEXT_MAX = 70;

export const isRefValue = (value: unknown): value is { $ref: string } => typeof value === 'object'
  && value !== null
  && !Array.isArray(value)
  && typeof (value as { $ref?: unknown }).$ref === 'string';

const documentOf = (id: string): string => {
  const at = id.indexOf('/');
  return at > 0 ? id.slice(0, at) : '';
};

const clip = (text: string): string => JSON.stringify(text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text);

function shortValue(value: unknown): string {
  if (typeof value === 'string') return clip(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  if (Array.isArray(value)) return `[…${value.length}]`;
  if (typeof value === 'object') return `{…${Object.keys(value).length}}`;
  return '?';
}

function parentsOf(root: IBlueprintNodeDoc): Map<string, IBlueprintNodeDoc> {
  const parents = new Map<string, IBlueprintNodeDoc>();
  const walk = (node: IBlueprintNodeDoc): void => {
    for (const child of node.children ?? []) {
      parents.set(child.id, node);
      walk(child);
    }
  };
  walk(root);
  return parents;
}

function parseReferenceParts(reference: string): { namespace: string; type: string; name: string; version: string } | null {
  const m = /^_ns_(.+?)_t_([a-z][A-Za-z0-9]*)_n_(.+)_v_([A-Za-z0-9_]+)$/.exec(reference);
  return m ? { namespace: m[1], type: m[2], name: m[3], version: m[4].replace(/_/g, '.') } : null;
}

function blockLabelOf(reference: string): string {
  const parts = parseReferenceParts(reference);
  if (!parts) return reference;
  if (parts.type === 'prefab') return `prefab ${parts.namespace}/${parts.name}`;
  return `${parts.namespace}/${parts.name}${parts.type === 'component' ? '' : ` (${parts.type})`}`;
}

function nodeLabelOf(node: IBlueprintNodeDoc): string | undefined {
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

function providerOf(
  root: IBlueprintNodeDoc,
  parents: Map<string, IBlueprintNodeDoc>,
  target: { readonly consumerId: string; readonly name: string },
): IBlueprintNodeDoc | null {
  const doc = documentOf(target.consumerId);
  if (target.name.startsWith('#')) return PageTreeOps.findNode(root, doc ? `${doc}/${target.name.slice(1)}` : target.name.slice(1));
  const provides = (node: IBlueprintNodeDoc): boolean => documentOf(node.id) === doc && parseReferenceParts(node.reference)?.name === target.name;
  let level: IBlueprintNodeDoc | null | undefined = PageTreeOps.findNode(root, target.consumerId);
  let first = true;
  while (level) {
    for (const child of level.children ?? []) if (child.id !== target.consumerId && provides(child)) return child;
    if (!first && provides(level)) return level;
    first = false;
    level = parents.get(level.id);
  }
  return null;
}

function resolveRef(
  root: IBlueprintNodeDoc,
  parents: Map<string, IBlueprintNodeDoc>,
  entry: { readonly consumerId: string; readonly setting: string; readonly ref: string },
): IResolvedRef {
  const slash = entry.ref.indexOf('/');
  const name = slash > 0 ? entry.ref.slice(0, slash) : entry.ref;
  const key = slash > 0 ? entry.ref.slice(slash + 1) : '';
  const provider = key ? providerOf(root, parents, { consumerId: entry.consumerId, name }) : null;
  const values = provider?.settings?.values;
  if (provider && typeof values === 'object' && values !== null && key in values) {
    return {
      setting: entry.setting,
      ref: entry.ref,
      at: { node: provider.id, path: ['values', key] },
      value: (values as Record<string, unknown>)[key],
    };
  }
  return { setting: entry.setting, ref: entry.ref, at: provider ? { node: provider.id, path: [] } : null, value: undefined };
}

function shortRef(resolved: IResolvedRef, defaultLanguage: string | null): string {
  if (!resolved.at) return `→${resolved.ref} (no provider found)`;
  const where = `${resolved.at.node} › ${resolved.at.path.join('.')}`;
  const byLang = resolved.value;
  if (typeof byLang === 'object' && byLang !== null && !Array.isArray(byLang)) {
    const langs = Object.keys(byLang);
    const original = (byLang as Record<string, unknown>)[defaultLanguage ?? langs[0] ?? ''];
    return `→${resolved.ref} ${typeof original === 'string' ? clip(original) : shortValue(original)} [${langs.join(' ')}] @ ${where}`;
  }
  return `→${resolved.ref} ${shortValue(byLang)} @ ${where}`;
}

/** Formats blueprint pages as outlines, node lists, and resolved branches for assistant inspection. */
export class PageOutline {
  static referenceParts(reference: string): { namespace: string; type: string; name: string; version: string } | null {
    return parseReferenceParts(reference);
  }

  static outlineOf(page: IPageDoc): string {
    const parents = parentsOf(page);
    const lines: string[] = [];
    const meta = page.meta ? Object.entries(page.meta).filter(([key]) => key !== 'i18n').map(([key, value]) => `${key}=${shortValue(value)}`) : [];
    lines.push(`route ${page.pattern}${meta.length ? ` · meta ${meta.join(' ')}` : ''}${page.meta?.i18n ? ` · meta.i18n [${Object.keys(page.meta.i18n).join(' ')}]` : ''}`);
    if (page.fields?.length) lines.push(`open fields ${page.fields.map((f) => `${f.node}.${f.setting} "${f.label}"`).join('  ')}`);
    const walk = (node: IBlueprintNodeDoc, depth: number): void => {
      const settings = Object.entries(node.settings ?? {}).map(([key, value]) => {
        if (isRefValue(value)) {
          const resolved = resolveRef(page, parents, { consumerId: node.id, setting: key, ref: value.$ref });
          const provider = resolved.at ? PageTreeOps.findNode(page, resolved.at.node) : null;
          const lang = typeof provider?.settings?.defaultLanguage === 'string' ? provider.settings.defaultLanguage : null;
          return `${key}${shortRef(resolved, lang)}`;
        }
        return `${key}=${shortValue(value)}`;
      });
      lines.push(`${'  '.repeat(depth)}${node.id}  ${blockLabelOf(node.reference)}${node.slot && node.slot !== 'default' ? `  slot=${node.slot}` : ''}${settings.length ? `  ${settings.join('  ')}` : ''}`);
      for (const child of node.children ?? []) walk(child, depth + 1);
    };
    walk(page, 0);
    return lines.join('\n');
  }

  static nodesOf(page: IPageDoc): IPageNode[] {
    const nodes: IPageNode[] = [];
    const walk = (node: IBlueprintNodeDoc, parent: string | null, depth: number): void => {
      const label = nodeLabelOf(node);
      nodes.push({
        id: node.id,
        block: blockLabelOf(node.reference),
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

  static branchOf(page: IPageDoc, id: string): { node: IBlueprintNodeDoc; refs: IResolvedRef[] } {
    const node = PageTreeOps.findNode(page, id);
    if (!node) throw new PageEditError(`no block ${id} on this page`);
    const parents = parentsOf(page);
    const refs = Object.entries(node.settings ?? {})
      .filter(([, value]) => isRefValue(value))
      .map(([key, value]) => resolveRef(page, parents, { consumerId: id, setting: key, ref: (value as { $ref: string }).$ref }));
    return { node, refs };
  }

  static countBlocks(node: IBlueprintNodeDoc): number {
    return 1 + (node.children ?? []).reduce((n, child) => n + PageOutline.countBlocks(child), 0);
  }
}

/** @deprecated Use PageOutline.referenceParts(...) instead. */
export function referenceParts(reference: string): { namespace: string; type: string; name: string; version: string } | null {
  return PageOutline.referenceParts(reference);
}

/** @deprecated Use PageOutline.outlineOf(...) instead. */
export function outlineOf(page: IPageDoc): string {
  return PageOutline.outlineOf(page);
}

/** @deprecated Use PageOutline.nodesOf(...) instead. */
export function nodesOf(page: IPageDoc): IPageNode[] {
  return PageOutline.nodesOf(page);
}

/** @deprecated Use PageOutline.branchOf(...) instead. */
export function branchOf(page: IPageDoc, id: string): { node: IBlueprintNodeDoc; refs: IResolvedRef[] } {
  return PageOutline.branchOf(page, id);
}

/** @deprecated Use PageOutline.countBlocks(...) instead. */
export const countBlocks = (node: IBlueprintNodeDoc): number => PageOutline.countBlocks(node);
