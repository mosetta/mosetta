// The editor↔server contract for the content API: tokens shared by the server facet
// (content.server.ts) and — next step — the client facet via useServerAction. Symmetric pages/prefabs
// groups (revisioned entities) + the provider catalog.
import {
  ICatalogEntry,
  IContentEntity,
  ILoadedContent,
  IPageDoc,
  IPrefabDoc,
  PrefabType,
} from '@distrojs/content';
import { ServerActionToken } from '@distrojs/server-action/core';

// Domain failures are structured results (not transport 5xx): the editor UI branches on `code`
// (NOT_FOUND / ALREADY_EXISTS / NO_REVISION / NOT_A_DRAFT / PUBLISH_VALIDATION / …).
export type ContentActionResult<T>
  = | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly code: string; readonly message: string; readonly issues?: string[] };

// ---- pages ----
export const listPagesToken = new ServerActionToken<
  {},
  ContentActionResult<{ pages: IContentEntity[] }>
>({ actionName: 'listPages', serverModuleName: 'content', tags: ['pages'] });

export const loadPageToken = new ServerActionToken<
  { name: string; rev?: number },
  ContentActionResult<{ page: ILoadedContent<IPageDoc> }>
>({ actionName: 'loadPage', serverModuleName: 'content', tags: ['pages'] });

export const createPageToken = new ServerActionToken<
  { name: string; page: IPageDoc },
  ContentActionResult<{ rev: number }>
>({ actionName: 'createPage', serverModuleName: 'content', invalidates: ['pages'] });

export const savePageDraftToken = new ServerActionToken<
  { name: string; rev: number; page: IPageDoc },
  ContentActionResult<{ warnings: string[] }>
>({ actionName: 'savePageDraft', serverModuleName: 'content', invalidates: ['pages'] });

export const createPageDraftToken = new ServerActionToken<
  { name: string; fromRev?: number },
  ContentActionResult<{ rev: number; page: IPageDoc }>
>({ actionName: 'createPageDraft', serverModuleName: 'content', invalidates: ['pages'] });

export const publishPageToken = new ServerActionToken<
  { name: string; rev: number },
  ContentActionResult<{ live: number }>
>({ actionName: 'publishPage', serverModuleName: 'content', invalidates: ['pages'] });

export const discardPageDraftToken = new ServerActionToken<
  { name: string; rev: number },
  ContentActionResult<{}>
>({ actionName: 'discardPageDraft', serverModuleName: 'content', invalidates: ['pages'] });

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

export const createPrefabToken = new ServerActionToken<
  { name: string; type: PrefabType; prefab: IPrefabDoc },
  ContentActionResult<{ rev: number }>
>({ actionName: 'createPrefab', serverModuleName: 'content', invalidates: ['prefabs'] });

export const savePrefabDraftToken = new ServerActionToken<
  { name: string; rev: number; prefab: IPrefabDoc },
  ContentActionResult<{ warnings: string[] }>
>({ actionName: 'savePrefabDraft', serverModuleName: 'content', invalidates: ['prefabs'] });

export const createPrefabDraftToken = new ServerActionToken<
  { name: string; fromRev?: number },
  ContentActionResult<{ rev: number; prefab: IPrefabDoc }>
>({ actionName: 'createPrefabDraft', serverModuleName: 'content', invalidates: ['prefabs'] });

export const publishPrefabToken = new ServerActionToken<
  { name: string; rev: number },
  ContentActionResult<{ live: number }>
>({ actionName: 'publishPrefab', serverModuleName: 'content', invalidates: ['prefabs'] });

export const discardPrefabDraftToken = new ServerActionToken<
  { name: string; rev: number },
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
