// Content domain model: pages and prefabs are revisioned entities.
//
// TWO separate axes (they used to share one):
//  - VERSIONS — the publish history: an integer axis assigned at publish time (no semver — content
//    has no API-compat semantics); exactly one version per entity is `published` (= live), the rest
//    are `archived`, all of them immutable.
//  - DRAFTS — a flat, unordered set of working copies, each under its own random id. Drafts are
//    NOT in the meta: recording them there would make the meta a shared write hotspot between
//    concurrent editors — the exact race the split exists to remove. They are a prefix LISTING.

import type { TWorkbenchRoles } from './workbench';

export type ContentKind = 'pages' | 'prefabs';

export type RevisionStatus = 'published' | 'archived';

export type PrefabType = 'page' | 'unit';

// The per-entity meta document (`pages/<name>/page.json` / `prefabs/<name>/prefab.json`).
// Mutated ONLY at publish — a rare, owner-visible operation; draft churn never touches it.
export interface IContentMeta {
  /** The stable resource scope; a route or display name never changes it. */
  readonly scopeId: string;
  /** Changes whenever access-relevant metadata changes. */
  readonly accessVersion: number;
  /** the published (live) version, or null while nothing is published yet */
  readonly live: number | null;
  /** every published-ever version (stringified int key) → its status; exactly one is 'published' */
  readonly versions: Record<string, RevisionStatus>;
  /** the names given at publish, by version — a publication may be called something */
  readonly names?: Record<string, string>;
  /** prefabs only: what the prefab is a template of (previously encoded in the file name) */
  readonly type?: PrefabType;
  /**
   * FROZEN by the platform (the workbench page of a platform project): no new draft, no publish,
   * no delete — and no other page may publish under its route. Its content is a live reference, so
   * it never needs editing; the platform's deploy changes what it becomes.
   */
  readonly locked?: boolean;
  /**
   * An ADDRESS of the site, not a page (endpoints.ts) — set when it is created, never changed: a
   * listing tells addresses from pages without opening a document
   */
  readonly endpoint?: 'handler' | 'action';
}

// ---- drafts ----------------------------------------------------------------------------------

/**
 * The WORKING fields a draft document carries on top of its content. They live inline in the doc
 * (not in an envelope) so every reader of a draft — preview, ssr, the editor — sees the same shape
 * a published document has; publish strips them the way it strips history/redo.
 */
export interface IDraftFields {
  /**
   * The draft's write sequence — the optimistic-concurrency token. Every accepted save must carry
   * exactly `stored.seq + 1`: a writer that fell behind (someone else saved meanwhile) breaks the
   * chain and is refused at the trust boundary (412), which the editor answers with fork-or-rollback.
   */
  readonly seq: number;
  /** ISO timestamp of the draft's creation */
  readonly createdAt: string;
  /** the published version this draft's lineage started from; absent when none was published */
  readonly baseRev?: number;
  /** an optional human label for pickers/tabs */
  readonly title?: string;
}

/** what a draft listing returns per draft — the fields, never the content */
export interface IDraftSummary extends IDraftFields {
  readonly id: string;
  /** the route the draft would publish under — a page's; read with the summary, the doc is at hand */
  readonly pattern?: string;
}

/** draft ids are random (no coordination on create); dot-free so a preview token can carry one */
export const DRAFT_ID_RE = /^[a-z0-9][a-z0-9-]{5,63}$/;

/** the published form of a draft document: every working field stripped */
export function publishedFormOf<T extends object>(doc: T): Omit<T, 'history' | 'redo' | keyof IDraftFields> {
  const {
    history: _history, redo: _redo, seq: _seq, createdAt: _createdAt, baseRev: _baseRev, title: _title, ...body
  } = doc as T & Partial<IDraftFields> & { history?: unknown; redo?: unknown };
  return body;
}

/** the slot a child belongs to when it names none — spelled out where the tree is manipulated */
export const DEFAULT_SLOT = 'default';

// A tree node as persisted in content documents. Deliberately self-contained (not imported from the
// legacy @mosetta/core): the JSON contract is owned by this package — includes the
// node-settings target model (`settings`) the runtime types will converge to.
export interface IBlueprintNodeDoc {
  readonly id: string;
  /** canonical full module name: _ns_<ns>_t_<type>_n_<name>_v_<version> */
  readonly reference: string;
  readonly children: IBlueprintNodeDoc[];
  readonly slot?: string;
  readonly settings?: Record<string, unknown>;
  /** effective-ssr flag (SSR epic): true on the ROOT enables server rendering; false opts a
   * branch out (not re-enablable deeper — no islands); absent → inherit */
  readonly ssr?: boolean;
  /**
   * A PROVIDER that takes new blocks under its wing: a block placed in its reach (inserted,
   * pasted) gets its bindable fields of the provider's type linked to it at once. The editor's
   * business — no renderer reads it.
   */
  readonly autoBind?: boolean;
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

// A page document — the exact flat shape the render path consumes (public/pages/<name>.json).
// A DRAFT of it additionally carries the working fields (IDraftFields) and the undo stacks;
// publish strips them all — a published version is pure content.
/**
 * What a page says ABOUT itself — the head tags, the entry in an article list, the share card.
 * Versioned with the document like the pattern is. Every field optional: a page without meta is
 * a page with an empty head.
 */
export interface IPageMeta {
  readonly title?: string;
  readonly description?: string;
  /** an absolute URL of the cover / share image */
  readonly image?: string;
  /** an absolute URL of the page's own icon — else the site's (the project's icon) */
  readonly icon?: string;
  /** ISO date (YYYY-MM-DD) — what an article list sorts by */
  readonly date?: string;
  /** the category an article list filters by (`?category=<key>`) */
  readonly category?: string;
  /** kept out of search engines: `robots: noindex` in the head, left out of the sitemap */
  readonly noindex?: boolean;
  /**
   * The words in the project's other languages, by language code: a reader of `/ru/…` gets the
   * Russian title and description, a field left out reads the original
   */
  readonly i18n?: Readonly<Record<string, IPageMetaWords>>;
}

/** the part of a page's meta that is words — what a translation gives in another language */
export interface IPageMetaWords {
  readonly title?: string;
  readonly description?: string;
}

/** a setting of one of a prefab's blocks each instance sets for itself */
export interface IPrefabField {
  /** the block's id as the prefab authored it */
  readonly node: string;
  readonly setting: string;
  /** what the instance's form calls it */
  readonly label: string;
}

export interface IPageDoc extends IBlueprintNodeDoc, Partial<IDraftFields> {
  /** route pattern; versioned WITH the doc so publishing changes the route atomically */
  readonly pattern: string;
  /**
   * A PREFAB's open fields — carried only by a prefab opened in the editor, which edits every tree
   * in a page's shape (see prefabAsPage); a page has none
   */
  readonly fields?: readonly IPrefabField[];
  /**
   * A page DRAFT's blocks taken from drafts of the site's palettes (ADR-0076): the rules a preview
   * address carries as `previewOverride` (preview.ts — `acme.button:12`), kept by the draft. Its
   * previews show them, the site never; a page carrying them is not published
   */
  readonly previewOverride?: string;
  /**
   * An ADDRESS of the site, not a page (endpoints.ts): its route answers with a handler of the
   * root's server module (the root's settings what this address sets for it), or with one of its
   * actions, called as at its own route
   */
  readonly endpoint?: { readonly kind: 'handler'; readonly handler: string } | { readonly kind: 'action'; readonly action: string };
  readonly meta?: IPageMeta;
  readonly fallback?: string;
  readonly devOnly?: boolean;
  /** the draft's working memory (undo); publish strips it — a published page carries none */
  readonly history?: readonly IPageHistoryEntry[];
  /** steps undone and waiting to be redone; in the document like history is — it would be
   * surprising for one direction to survive a reload and the other not. A fresh edit clears it */
  readonly redo?: readonly IPageRedoEntry[];
}

// A prefab document. `type` lives in the meta, not here; drafts carry the working fields too.
export interface IPrefabDoc extends Partial<IDraftFields> {
  readonly root: IBlueprintNodeDoc;
  /** the settings each instance sets for itself */
  readonly fields?: readonly IPrefabField[];
  readonly attributes?: Record<string, unknown>;
  readonly devOnly?: boolean;
  /** a draft's undo memory, in the page shape the editor edits it in */
  readonly history?: readonly IPageHistoryEntry[];
  readonly redo?: readonly IPageRedoEntry[];
}

export interface IContentEntity {
  readonly name: string;
  readonly meta: IContentMeta;
  /** the entity's drafts (listing + working fields) — the meta knows nothing about them */
  readonly drafts: readonly IDraftSummary[];
}

/** a loaded PUBLISHED (or archived) version */
export interface ILoadedContent<TDoc> {
  readonly name: string;
  readonly meta: IContentMeta;
  readonly rev: number;
  readonly doc: TDoc;
}

/** a loaded draft — identified by its id, no meta involved */
export interface ILoadedDraft<TDoc> {
  readonly name: string;
  readonly id: string;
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
  /**
   * An INTERNAL block: a tool's own (an editor panel, the workbench shell, the editor's fallback),
   * placed by the platform's pages and never offered to an author. Stamped by the build from the
   * `markInternalTile` import the facet made; absent on everything else.
   */
  readonly internal?: boolean;
}

export interface ICatalogEntry extends IModuleDescriptor {
  /** a paired `editor`-facet module (same namespace+name+version) exists → the editor has a settings form */
  readonly hasEditor: boolean;
  /** the block's icon (`<name>.icon.svg` beside its module), where it can be fetched; absent — none */
  readonly iconUrl?: string;
  /** the block's page (what its sides say of it in doc comments, as Markdown), where it can be fetched; absent — none */
  readonly docUrl?: string;
  /**
   * Where the block's tile host keeps its public tiles, for a block of a host other than the
   * site's primary (a project's tile palette) — what its code is loaded from; absent — the primary's.
   */
  readonly base?: string;
}

/**
 * A PREFAB a library brings (the catalog names it beside its distribution's blocks): placed on a
 * page, it is LIVE — `reference` names no version, the page always takes its current form.
 */
export interface ILibraryPrefabEntry {
  readonly namespace: string;
  readonly name: string;
  /** the distribution version that brought it */
  readonly version: string;
  /** what a page names to place it: `_ns_<namespace>_t_prefab_n_<name>_v_live` */
  readonly reference: string;
}

/**
 * A DISTRIBUTION as its catalog entity describes it (`mosetta.json` of its package): what it is
 * called, what it brings, its pictures, where its source lives. `internal` — a tool's own (the
 * editor): no blocks for authors.
 */
export interface IDistributionEntry {
  readonly id: string;
  readonly namespace: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly source?: string;
  readonly iconUrl?: string;
  readonly coverUrl?: string;
  readonly internal?: boolean;
  /** the distribution others are built on (the UI kit): always connected */
  readonly base?: boolean;
  /** what this version says it changed — its section of the distribution's CHANGELOG.md */
  readonly changes?: string;
  /** offered to other sites as a service: what it asks to call on a site that takes it */
  readonly service?: { readonly grant: readonly string[] };
  /** the parts it plays in a workbench (workbench.ts) — the assistant's turn, dictation, its tools, the icon drawn: each its action */
  readonly workbench?: TWorkbenchRoles;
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
