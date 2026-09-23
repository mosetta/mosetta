// The editor↔server contract for the content API: tokens shared by the server facet
// (content.server.ts) and — next step — the client facet via useServerAction. Symmetric pages/prefabs
// groups (revisioned entities) + the provider catalog.
import {
  ICatalogEntry,
  IContentEntity,
  IContentMeta,
  IDraftSummary,
  ILoadedContent,
  ILoadedDraft,
  IPageDoc,
  IPrefabDoc,
  PrefabType,
} from '@distrojs/content';
import { ServerActionToken } from '@distrojs/server-action/core';

// Domain failures are structured results (not transport 5xx): the editor UI branches on `code`
// (NOT_FOUND / ALREADY_EXISTS / NO_REVISION / NO_DRAFT / CONFLICT / PUBLISH_VALIDATION / …).
export type ContentActionResult<T>
  = | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly code: string; readonly message: string; readonly issues?: string[] };

// ---- pages ----

/** a draft in the pages listing: the summary plus the ROUTE its working copy currently carries
 * (patterns are versioned with the doc — a draft may be moving the page to another path) */
export interface IPageDraftListItem extends IDraftSummary {
  readonly pattern: string | null;
}

/**
 * A page as the panel lists it. The entity name stays the storage key; the PATTERNS are read out
 * of the documents (live revision + each draft) because the meta deliberately knows nothing about
 * content — the panel presents routes, so the listing carries them.
 */
export interface IPageListEntry {
  readonly name: string;
  readonly meta: IContentMeta;
  readonly drafts: readonly IPageDraftListItem[];
  /** the live revision's route, or null while nothing is published */
  readonly livePattern: string | null;
}

export const listPagesToken = new ServerActionToken<
  {},
  ContentActionResult<{ pages: IPageListEntry[] }>
>({ actionName: 'listPages', serverModuleName: 'content', tags: ['pages'] });

export const loadPageToken = new ServerActionToken<
  { name: string; rev?: number },
  ContentActionResult<{ page: ILoadedContent<IPageDoc> }>
>({ actionName: 'loadPage', serverModuleName: 'content', tags: ['pages'] });

export const loadPageDraftToken = new ServerActionToken<
  { name: string; draftId: string },
  ContentActionResult<{ draft: ILoadedDraft<IPageDoc> }>
>({ actionName: 'loadPageDraft', serverModuleName: 'content', tags: ['pages'] });

export const createPageToken = new ServerActionToken<
  { name: string; page: IPageDoc },
  ContentActionResult<{ draftId: string }>
>({ actionName: 'createPage', serverModuleName: 'content', invalidates: ['pages'] });

export const savePageDraftToken = new ServerActionToken<
  { name: string; draftId: string; page: IPageDoc },
  ContentActionResult<{ warnings: string[] }>
>({ actionName: 'savePageDraft', serverModuleName: 'content', invalidates: ['pages'] });

export const createPageDraftToken = new ServerActionToken<
  { name: string; fromRev?: number },
  ContentActionResult<{ draftId: string; page: IPageDoc }>
>({ actionName: 'createPageDraft', serverModuleName: 'content', invalidates: ['pages'] });

// the conflict modal's "fork": the LOCAL working copy survives under a fresh draft identity
export const forkPageDraftToken = new ServerActionToken<
  { name: string; page: IPageDoc },
  ContentActionResult<{ draftId: string; page: IPageDoc }>
>({ actionName: 'forkPageDraft', serverModuleName: 'content', invalidates: ['pages'] });

export const publishPageToken = new ServerActionToken<
  { name: string; draftId: string },
  ContentActionResult<{ live: number; untranslated: Record<string, number> }>
>({ actionName: 'publishPage', serverModuleName: 'content', invalidates: ['pages'] });

export const discardPageDraftToken = new ServerActionToken<
  { name: string; draftId: string },
  ContentActionResult<{}>
>({ actionName: 'discardPageDraft', serverModuleName: 'content', invalidates: ['pages'] });

/** the project's languages (content config.json): the default first */
export const projectLanguagesToken = new ServerActionToken<
  {},
  ContentActionResult<{ languages: string[]; defaultLanguage: string }>
>({ actionName: 'projectLanguages', serverModuleName: 'content', tags: ['languages'] });

/** a picture from the settings form → the public store's media folder → its URL */
export const uploadMediaToken = new ServerActionToken<
  { name: string; type: string; data: string },
  ContentActionResult<{ url: string; key: string }>
>({ actionName: 'uploadMedia', serverModuleName: 'content' });

export const deletePageToken = new ServerActionToken<
  { name: string },
  ContentActionResult<{}>
>({ actionName: 'deletePage', serverModuleName: 'content', invalidates: ['pages'] });

// ---- prefabs ----
export const listPrefabsToken = new ServerActionToken<
  {},
  ContentActionResult<{ prefabs: IContentEntity[] }>
>({ actionName: 'listPrefabs', serverModuleName: 'content', tags: ['prefabs'] });

export const loadPrefabToken = new ServerActionToken<
  { name: string; rev?: number },
  ContentActionResult<{ prefab: ILoadedContent<IPrefabDoc> }>
>({ actionName: 'loadPrefab', serverModuleName: 'content', tags: ['prefabs'] });

export const loadPrefabDraftToken = new ServerActionToken<
  { name: string; draftId: string },
  ContentActionResult<{ draft: ILoadedDraft<IPrefabDoc> }>
>({ actionName: 'loadPrefabDraft', serverModuleName: 'content', tags: ['prefabs'] });

export const createPrefabToken = new ServerActionToken<
  { name: string; type: PrefabType; prefab: IPrefabDoc },
  ContentActionResult<{ draftId: string }>
>({ actionName: 'createPrefab', serverModuleName: 'content', invalidates: ['prefabs'] });

export const savePrefabDraftToken = new ServerActionToken<
  { name: string; draftId: string; prefab: IPrefabDoc },
  ContentActionResult<{ warnings: string[] }>
>({ actionName: 'savePrefabDraft', serverModuleName: 'content', invalidates: ['prefabs'] });

export const createPrefabDraftToken = new ServerActionToken<
  { name: string; fromRev?: number },
  ContentActionResult<{ draftId: string; prefab: IPrefabDoc }>
>({ actionName: 'createPrefabDraft', serverModuleName: 'content', invalidates: ['prefabs'] });

export const forkPrefabDraftToken = new ServerActionToken<
  { name: string; prefab: IPrefabDoc },
  ContentActionResult<{ draftId: string; prefab: IPrefabDoc }>
>({ actionName: 'forkPrefabDraft', serverModuleName: 'content', invalidates: ['prefabs'] });

export const publishPrefabToken = new ServerActionToken<
  { name: string; draftId: string },
  ContentActionResult<{ live: number }>
>({ actionName: 'publishPrefab', serverModuleName: 'content', invalidates: ['prefabs'] });

export const discardPrefabDraftToken = new ServerActionToken<
  { name: string; draftId: string },
  ContentActionResult<{}>
>({ actionName: 'discardPrefabDraft', serverModuleName: 'content', invalidates: ['prefabs'] });

export const deletePrefabToken = new ServerActionToken<
  { name: string },
  ContentActionResult<{}>
>({ actionName: 'deletePrefab', serverModuleName: 'content', invalidates: ['prefabs'] });

// ---- catalog ----
export const listComponentsToken = new ServerActionToken<
  { types?: string[] },
  ContentActionResult<{ components: ICatalogEntry[] }>
>({ actionName: 'listComponents', serverModuleName: 'content', tags: ['catalog'] });
