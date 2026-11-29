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

const REFERENCE_RE = /^_ns_(.+?)_t_([a-z][A-Za-z0-9]*)_n_(.+)_v_([A-Za-z0-9_]+)$/;

const newer = (a: string, b: string): number => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/** where the catalog's blocks find their schemas */
export function blockSchemas(entries: readonly ICatalogSettingsEntry[]): TBlockSchemaOf {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const newest = new Map<string, ICatalogSettingsEntry>();
  for (const entry of entries) {
    if (!entry.settings) continue;
    const key = `${entry.reference.namespace}/${entry.reference.type}/${entry.reference.name}`;
    const held = newest.get(key);
    if (!held || newer(entry.reference.version, held.reference.version) > 0) newest.set(key, entry);
  }
  return (reference) => {
    const own = byId.get(reference);
    if (own?.settings) return { schema: own.settings, version: own.reference.version, own: true };
    const m = REFERENCE_RE.exec(reference);
    const other = m ? newest.get(`${m[1]}/${m[2]}/${m[3]}`) : undefined;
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
  const m = REFERENCE_RE.exec(issue.reference);
  const block = m ? `${m[1]}/${m[3]}` : issue.reference;
  return `${issue.node} (${block}) › ${issue.path || 'settings'}: ${issue.message}${issue.by ? ` (checked by version ${issue.by})` : ''}`;
}
