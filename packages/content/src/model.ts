// Content domain model: pages and prefabs are revisioned entities on two axes (versions + drafts).

export type TContentKind = 'pages' | 'prefabs';
/** @deprecated Use TContentKind instead. */
export type { TContentKind as ContentKind };

export type TRevisionStatus = 'published' | 'archived';
/** @deprecated Use TRevisionStatus instead. */
export type { TRevisionStatus as RevisionStatus };

export type TPrefabType = 'page' | 'unit';
/** @deprecated Use TPrefabType instead. */
export type { TPrefabType as PrefabType };

// The per-entity meta document (`pages/<name>/page.json` / `prefabs/<name>/prefab.json`).
export interface IContentMeta {
  /** The stable resource scope; a route or display name never changes it. */
  readonly scopeId: string;
  /** Changes whenever access-relevant metadata changes. */
  readonly accessVersion: number;
  /** the published (live) version, or null while nothing is published yet */
  readonly live: number | null;
  /** every published-ever version (stringified int key) -> its status; exactly one is 'published' */
  readonly versions: Record<string, TRevisionStatus>;
  /** the names given at publish, by version — a publication may be called something */
  readonly names?: Record<string, string>;
  /** prefabs only: what the prefab is a template of */
  readonly type?: TPrefabType;
  /** FROZEN by the platform: no new draft, no publish, no delete, and no route shadowing. */
  readonly locked?: boolean;
  /** An ADDRESS of the site, not a page (endpoints.ts). */
  readonly endpoint?: 'handler' | 'action';
}

// ---- drafts ----------------------------------------------------------------------------------

/** Working fields carried inline by a draft document; stripped on publish. */
export interface IDraftFields {
  /** Optimistic-concurrency write sequence (`stored.seq + 1` on save). */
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
  /** the route the draft would publish under — a page's */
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

export interface IBlueprintNodeDoc {
  readonly id: string;
  /** canonical full module name: _ns_<ns>_t_<type>_n_<name>_v_<version> */
  readonly reference: string;
  readonly children: IBlueprintNodeDoc[];
  readonly slot?: string;
  readonly settings?: Record<string, unknown>;
  /** effective-ssr flag: true on root enables SSR; false opts branch out; absent inherits */
  readonly ssr?: boolean;
  /** Provider auto-bind flag (editor-only; no renderer reads it). */
  readonly autoBind?: boolean;
}

export interface IPageAction {
  readonly type: 'insert' | 'remove' | 'settings' | 'ssr' | 'paste' | 'cut' | 'move';
  readonly nodeId: string;
  readonly reference?: string;
}

export type TPageSnapshot = Omit<IPageDoc, 'history' | 'redo'>;

export interface IPageHistoryEntry {
  readonly action: IPageAction;
  readonly before: TPageSnapshot;
}

export interface IPageRedoEntry {
  readonly action: IPageAction;
  readonly after: TPageSnapshot;
}

/** how many steps a draft remembers; the oldest falls off, keeping the JSON bounded */
export const PAGE_HISTORY_LIMIT = 20;

export interface IPageMeta {
  readonly title?: string;
  readonly description?: string;
  readonly image?: string;
  readonly icon?: string;
  readonly date?: string;
  readonly category?: string;
  readonly noindex?: boolean;
  readonly i18n?: Readonly<Record<string, IPageMetaWords>>;
}

export interface IPageMetaWords {
  readonly title?: string;
  readonly description?: string;
}

/** a setting of one of a prefab's blocks each instance sets for itself */
export interface IPrefabField {
  readonly node: string;
  readonly setting: string;
  readonly label: string;
}

export interface IPageDoc extends IBlueprintNodeDoc, Partial<IDraftFields> {
  /** route pattern; versioned WITH the doc so publishing changes the route atomically */
  readonly pattern: string;
  readonly fields?: readonly IPrefabField[];
  readonly previewOverride?: string;
  readonly endpoint?: { readonly kind: 'handler'; readonly handler: string } | { readonly kind: 'action'; readonly action: string };
  readonly meta?: IPageMeta;
  readonly fallback?: string;
  readonly devOnly?: boolean;
  readonly history?: readonly IPageHistoryEntry[];
  readonly redo?: readonly IPageRedoEntry[];
}

// A prefab document. `type` lives in the meta, not here; drafts carry the working fields too.
export interface IPrefabDoc extends Partial<IDraftFields> {
  readonly root: IBlueprintNodeDoc;
  readonly fields?: readonly IPrefabField[];
  readonly attributes?: Record<string, unknown>;
  readonly devOnly?: boolean;
  readonly history?: readonly IPageHistoryEntry[];
  readonly redo?: readonly IPageRedoEntry[];
}

export interface IContentEntity {
  readonly name: string;
  readonly meta: IContentMeta;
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

export {
  CANONICAL_REFERENCE_RE,
  ENTITY_NAME_RE,
  maxRevision,
} from './modelCatalog';
export type {
  IModuleDescriptorReference,
  IModuleDescriptor,
  ICatalogEntry,
  ILibraryPrefabEntry,
  IDistributionEntry,
} from './modelCatalog';
