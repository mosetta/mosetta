import { formatTileId, parseBlueprintRef } from '@mosetta/core/naming';
import type { TTileFacet } from '@mosetta/core/naming';
import { checkSettings } from './schemaCheck';
import type { ISettingsIssue, TSchema } from './schemaCheck';

/** a catalog entry as far as settings go: what it is, and its schema when it describes its settings */
export interface ICatalogSettingsEntry {
  readonly id: string;
  readonly reference: { readonly namespace: string; readonly name: string; readonly type: string; readonly version: string };
  readonly settings?: TSchema;
}

/** the schema a block reference is checked by — its own version's, else the newest version's of the block that has one */
export interface IBlockSchema {
  readonly schema: TSchema;
  readonly version: string;
  /** false — another version's: the block's own describes nothing */
  readonly own: boolean;
}

export type TBlockSchemaOf = (reference: string) => IBlockSchema | null;

const NUMERIC_ID_RE = /^[0-9]+$/;

function parseSemver(version: string): { readonly core: number[]; readonly pre: string[] } {
  const noBuild = version.trim().split('+', 1)[0];
  const dash = noBuild.indexOf('-');
  const coreStr = dash >= 0 ? noBuild.slice(0, dash) : noBuild;
  const preStr = dash >= 0 ? noBuild.slice(dash + 1) : '';
  return {
    core: coreStr.split('.').map((p) => Number.parseInt(p, 10) || 0),
    pre: preStr ? preStr.split('.') : [],
  };
}

function comparePre(a: string, b: string): number {
  const aNum = NUMERIC_ID_RE.test(a);
  const bNum = NUMERIC_ID_RE.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a < b ? -1 : 1;
}

const newer = (a: string, b: string): number => {
  const left = parseSemver(a);
  const right = parseSemver(b);
  for (let i = 0; i < Math.max(left.core.length, right.core.length); i++) {
    if ((left.core[i] ?? 0) !== (right.core[i] ?? 0)) return (left.core[i] ?? 0) - (right.core[i] ?? 0);
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    if (left.pre[i] !== right.pre[i]) return comparePre(left.pre[i], right.pre[i]);
  }
  return left.pre.length - right.pre.length;
};

/** where the catalog's blocks find their schemas */
export function blockSchemas(entries: readonly ICatalogSettingsEntry[]): TBlockSchemaOf {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const byCanonical = new Map(entries.map((entry) => [
    formatTileId({
      pkg: entry.reference.namespace,
      version: entry.reference.version,
      tile: entry.reference.name,
      facet: entry.reference.type as TTileFacet,
    }),
    entry,
  ]));
  const newest = new Map<string, ICatalogSettingsEntry>();
  for (const entry of entries) {
    if (!entry.settings) continue;
    const key = `${entry.reference.namespace}/${entry.reference.type}/${entry.reference.name}`;
    const held = newest.get(key);
    if (!held || newer(entry.reference.version, held.reference.version) > 0) newest.set(key, entry);
  }
  return (reference) => {
    const parsed = parseBlueprintRef(reference);
    const canonical = parsed ? formatTileId(parsed) : reference;
    const own = byId.get(reference) ?? byCanonical.get(canonical);
    if (own?.settings) return { schema: own.settings, version: own.reference.version, own: true };
    const other = parsed ? newest.get(`${parsed.pkg}/${parsed.facet}/${parsed.tile}`) : undefined;
    return other?.settings ? { schema: other.settings, version: other.reference.version, own: false } : null;
  };
}

/** a node of a page's tree, as far as settings go */
export interface ISettingsNode {
  readonly id: string;
  readonly reference: string;
  readonly settings?: unknown;
  readonly children?: readonly ISettingsNode[];
}

export interface INodeSettingsIssue extends ISettingsIssue {
  readonly node: string;
  readonly reference: string;
  /** the version whose schema checked it, when not the block's own */
  readonly by?: string;
}

/** one node's settings against its block's schema — nothing, when its block describes none */
export function nodeSettingsIssues(node: ISettingsNode, schemaOf: TBlockSchemaOf): INodeSettingsIssue[] {
  const described = schemaOf(node.reference);
  if (!described) return [];
  return checkSettings(described.schema, node.settings).map((issue) => ({
    ...issue,
    node: node.id,
    reference: node.reference,
    ...(described.own ? {} : { by: described.version }),
  }));
}

/** every block of a tree under `root` (the root itself — a page — is no block) against its schema */
export function treeSettingsIssues(root: ISettingsNode, schemaOf: TBlockSchemaOf): INodeSettingsIssue[] {
  const issues: INodeSettingsIssue[] = [];
  const walk = (node: ISettingsNode): void => {
    issues.push(...nodeSettingsIssues(node, schemaOf));
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of root.children ?? []) walk(child);
  return issues;
}

/** an issue in a line: `<node> (<namespace>/<name>) › <path>: <what is wrong>` */
export function settingsIssueLine(issue: INodeSettingsIssue): string {
  const parsed = parseBlueprintRef(issue.reference);
  const block = parsed ? `${parsed.pkg}/${parsed.tile}` : issue.reference;
  return `${issue.node} (${block}) › ${issue.path || 'settings'}: ${issue.message}${issue.by ? ` (checked by version ${issue.by})` : ''}`;
}
