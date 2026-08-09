// Content domain model: pages and prefabs are revisioned entities.
// A revision is an integer assigned by the server (no semver — content has no API-compat semantics);
// exactly one revision per entity may be `published` (= live), and published/archived are immutable.

export type ContentKind = 'pages' | 'prefabs';

export type RevisionStatus = 'draft' | 'published' | 'archived';

export type PrefabType = 'page' | 'unit';

// The per-entity meta document (`pages/<name>/page.json` / `prefabs/<name>/prefab.json`).
export interface IContentMeta {
  /** the published (live) revision, or null while nothing is published yet */
  readonly live: number | null;
  /** every known revision (stringified int key) → its status; at most one entry is 'published' */
  readonly versions: Record<string, RevisionStatus>;
  /** prefabs only: what the prefab is a template of (previously encoded in the file name) */
  readonly type?: PrefabType;
}

/** the slot a child belongs to when it names none — spelled out where the tree is manipulated */
export const DEFAULT_SLOT = 'default';

// A tree node as persisted in content documents. Deliberately self-contained (not imported from the
// legacy @distrojs/core): the JSON contract is owned by this package — includes the
// node-settings target model (`settings`) the runtime types will converge to.
export interface IModuleTreeNodeDoc {
  readonly id: string;
  /** canonical full module name: _ns_<ns>_t_<type>_n_<name>_v_<version> */
  readonly reference: string;
  readonly children: IModuleTreeNodeDoc[];
  readonly slot?: string;
  readonly settings?: Record<string, unknown>;
  /** effective-ssr flag (SSR epic): true on the ROOT enables server rendering; false opts a
   * branch out (not re-enablable deeper — no islands); absent → inherit */
  readonly ssr?: boolean;
}

// What was done to a page tree — the unit the draft's history is made of. One entry per mutation,
// structured so a history UI can list it and an undo can act on it without parsing prose.
export interface IPageAction {
  readonly type: 'insert' | 'remove' | 'settings' | 'ssr' | 'paste' | 'cut' | 'move';
  /** for a paste — the first arriving block's fresh id; the whole paste is ONE step */
  readonly nodeId: string;
  /** insert only: the module that went in */
  readonly reference?: string;
}

/** a page snapshot as stored inside history/redo entries: both stacks stripped — entries never
 * nest, or the JSON would grow without bound */
export type TPageSnapshot = Omit<IPageDoc, 'history' | 'redo'>;

/** one step of a draft's history: the action, and the page as it was BEFORE it */
export interface IPageHistoryEntry {
  readonly action: IPageAction;
  readonly before: TPageSnapshot;
}

/** an undone step waiting on the redo list: the action, and the page as it was AFTER it */
export interface IPageRedoEntry {
  readonly action: IPageAction;
  readonly after: TPageSnapshot;
}

/** how many steps a draft remembers; the oldest falls off, keeping the JSON bounded */
export const PAGE_HISTORY_LIMIT = 20;

// A page revision document — the exact flat shape the render path consumes (public/pages/<name>.json).
export interface IPageDoc extends IModuleTreeNodeDoc {
  /** route pattern; versioned WITH the doc so publishing changes the route atomically */
  readonly pattern: string;
  readonly fallback?: string;
  readonly devOnly?: boolean;
  /** the draft's working memory (undo); publish strips it — a published page carries none */
  readonly history?: readonly IPageHistoryEntry[];
  /** steps undone and waiting to be redone; in the document like history is — it would be
   * surprising for one direction to survive a reload and the other not. A fresh edit clears it */
  readonly redo?: readonly IPageRedoEntry[];
}

// A prefab revision document. `type` lives in the meta, not here.
export interface IPrefabDoc {
  readonly root: IModuleTreeNodeDoc;
  readonly attributes?: Record<string, unknown>;
  readonly devOnly?: boolean;
}

export interface IContentEntity {
  readonly name: string;
  readonly meta: IContentMeta;
}

export interface ILoadedContent<TDoc> {
  readonly name: string;
  readonly meta: IContentMeta;
  readonly rev: number;
  readonly doc: TDoc;
}

// Catalog: built from the provider's `public/modules.json` — a single catalog of entities
// (own modules + packaged ones); a descriptor = {id, reference, assets, dependencies}.
export interface IModuleDescriptorReference {
  readonly namespace: string;
  readonly name: string;
  readonly type: string;
  readonly version: string;
}

export interface IModuleDescriptor {
  readonly id: string;
  readonly reference: IModuleDescriptorReference;
  readonly assets?: readonly string[];
  readonly dependencies?: readonly string[];
  /**
   * A PAGE ROOT: the module a page names as its own root, not a block to place inside one. Stamped
   * by the build from the definer the facet imported; absent on everything else.
   */
  readonly isRoot?: boolean;
}

export interface ICatalogEntry extends IModuleDescriptor {
  /** a paired `editor`-facet module (same namespace+name+version) exists → the editor has a settings form */
  readonly hasEditor: boolean;
}

// Validation primitives shared by the zod factories and any plain-JS consumer (the node provider).
// Mirrors the canonical encoding in cli/runtime/naming.js — validation-only, not a parser.
export const CANONICAL_REFERENCE_RE = /^_ns_[A-Za-z0-9._-]+_t_[a-z][A-Za-z0-9]*_n_[A-Za-z0-9._-]+_v_[A-Za-z0-9_]+$/;

// Entity names follow the module/prefab naming convention: lowerCamel, alphanumeric.
export const ENTITY_NAME_RE = /^[a-z][A-Za-z0-9]*$/;

export function maxRevision(meta: IContentMeta): number | null {
  const revs = Object.keys(meta.versions).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return revs.length ? Math.max(...revs) : null;
}
