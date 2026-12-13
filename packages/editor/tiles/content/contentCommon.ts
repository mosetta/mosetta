// The editor↔server contract for the content API: tokens shared by the server facet
// (content.server.ts) and the client facets via useServerAction. One set of editing actions for
// both revisioned entities: a PAGE, or — with `kind: 'prefabs'` — a PREFAB, which travels in a
// page's shape (its root as the page's root, prefabAsPage) and is stored as the prefab it is.
// Plus the provider catalog.
import {
  TContentKind,
  ICatalogEntry,
  IDistributionEntry,
  IContentMeta,
  ILibraryPrefabEntry,
  IDraftSummary,
  ILoadedContent,
  ILoadedDraft,
  IPageDoc,
} from '@mosetta/content';
import type { TWorkbenchRoles } from '@mosetta/content/workbench';
import type { IContentMutationTarget } from '@mosetta/content';
import { ServerActionToken } from '@mosetta/server-action/core';

// Domain failures are structured results (not transport 5xx): the editor UI branches on `code`
// (NOT_FOUND / ALREADY_EXISTS / NO_REVISION / NO_DRAFT / CONFLICT / PUBLISH_VALIDATION / …).
export type TContentActionResult<T>
  = | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly code: string; readonly message: string; readonly issues?: string[] };

// ---- pages and prefabs ----

/** which entity an editing action is about; a page when absent */
export interface IKindInput {
  readonly kind?: TContentKind;
}

/** a draft in the pages listing: the summary plus the ROUTE its working copy currently carries
 * (patterns are versioned with the doc — a draft may be moving the page to another path) */
export interface IPageDraftListItem extends Omit<IDraftSummary, 'pattern'> {
  readonly pattern: string | null;
}

/**
 * A page as the panel lists it. The entity name stays the storage key. The listing includes
 * the route of the live revision and the working route of each draft.
 */
export interface IPageListEntry {
  readonly managed?: { readonly palette: string; readonly version: string };
  readonly name: string;
  readonly target: IContentMutationTarget;
  readonly meta: IContentMeta;
  readonly drafts: readonly IPageDraftListItem[];
  /** the live revision's route, or null while nothing is published */
  readonly livePattern: string | null;
}

export const listPagesToken = new ServerActionToken<
  IKindInput & { scopeId?: string; kinds?: readonly TContentKind[] },
  TContentActionResult<{ pages: IPageListEntry[]; prefabs?: IPageListEntry[] }>
>({ actionName: 'listPages', serverModuleName: 'content', tags: ['pages'] });

export const loadPageToken = new ServerActionToken<
  { name: string; rev?: number } & IKindInput,
  TContentActionResult<{ page: ILoadedContent<IPageDoc>; target: IContentMutationTarget }>
>({ actionName: 'loadPage', serverModuleName: 'content', tags: ['pages'] });

export const loadPageDraftToken = new ServerActionToken<
  { name: string; draftId: string } & IKindInput,
  TContentActionResult<{ draft: ILoadedDraft<IPageDoc>; target: IContentMutationTarget }>
>({ actionName: 'loadPageDraft', serverModuleName: 'content', tags: ['pages'] });

/**
 * A new page or prefab. With `preset`, a page starts as the site's pages do: its blocks inside the
 * site's page preset (or its home page's frame) — `started` says which, when either was used.
 */
export const createPageToken = new ServerActionToken<
  { scopeId: string; name: string; page: IPageDoc; preset?: boolean } & IKindInput,
  TContentActionResult<{ draftId: string; target: IContentMutationTarget; started?: 'pagePreset' | 'home' }>
>({ actionName: 'createPage', serverModuleName: 'content', invalidates: ['pages'] });

export const savePageDraftToken = new ServerActionToken<
  { name: string; target: IContentMutationTarget; draftId: string; page: IPageDoc } & IKindInput,
  TContentActionResult<{ warnings: string[] }>
>({ actionName: 'savePageDraft', serverModuleName: 'content', invalidates: ['pages'] });

export const createPageDraftToken = new ServerActionToken<
  { name: string; target: IContentMutationTarget; fromRev?: number } & IKindInput,
  TContentActionResult<{ draftId: string; target: IContentMutationTarget }>
>({ actionName: 'createPageDraft', serverModuleName: 'content', invalidates: ['pages'] });

// the conflict modal's "fork": the LOCAL working copy survives under a fresh draft identity
export const forkPageDraftToken = new ServerActionToken<
  { name: string; target: IContentMutationTarget; page: IPageDoc } & IKindInput,
  TContentActionResult<{ draftId: string; target: IContentMutationTarget }>
>({ actionName: 'forkPageDraft', serverModuleName: 'content', invalidates: ['pages'] });

export const publishPageToken = new ServerActionToken<
  { name: string; target: IContentMutationTarget; draftId: string; title?: string } & IKindInput,
  TContentActionResult<{ live: number }>
>({ actionName: 'publishPage', serverModuleName: 'content', invalidates: ['pages'] });

export const discardPageDraftToken = new ServerActionToken<
  { name: string; target: IContentMutationTarget; draftId: string } & IKindInput,
  TContentActionResult<{}>
>({ actionName: 'discardPageDraft', serverModuleName: 'content', invalidates: ['pages'] });

/** a published prefab of the project as the editor shows it: its live tree, in a page's shape */
export interface IPrefabTree {
  readonly name: string;
  readonly rev: number;
  readonly doc: IPageDoc;
}

/** the live trees of the project's prefabs named — the palette's previews, the tree's read-only rows,
 *  an instance's open fields; a prefab not published is left out */
export const prefabTreesToken = new ServerActionToken<
  { names: string[] },
  TContentActionResult<{ prefabs: IPrefabTree[] }>
>({ actionName: 'prefabTrees', serverModuleName: 'content', tags: ['pages'] });

/** the project's content config (config.json) — which languages its addresses serve, and more */
export const projectConfigToken = new ServerActionToken<
  {},
  TContentActionResult<{ config: Record<string, unknown> }>
>({ actionName: 'projectConfig', serverModuleName: 'content', tags: ['config'] });


/** everything readers kept of the live site is read anew — for a change made to the store by hand */
export const refreshLiveSiteToken = new ServerActionToken<
  {},
  TContentActionResult<{ refreshed: boolean }>
>({ actionName: 'refreshLiveSite', serverModuleName: 'content' });

export const deletePageToken = new ServerActionToken<
  { name: string; target: IContentMutationTarget } & IKindInput,
  TContentActionResult<{}>
>({ actionName: 'deletePage', serverModuleName: 'content', invalidates: ['pages'] });

export const movePageToken = new ServerActionToken<
  { name: string; target: IContentMutationTarget; scopeId: string; newName?: string } & IKindInput,
  TContentActionResult<{ target: IContentMutationTarget }>
>({ actionName: 'movePage', serverModuleName: 'content', invalidates: ['pages'] });

// ---- catalog ----
/** origin kind of a palette draft channel */
export type TPaletteDraftSource = 'github-pr' | 'gitlab-mr' | 'agent' | 'local' | 'ci';

/** a draft build of a tile palette, organized by channel, as the workbench shows it */
export interface IPaletteDraft {
  /** immutable folder/override slug (e.g. `pr-42-v2`, `agent-john-v1`) */
  readonly id: string;
  /** logical channel name (e.g. `pr-42`, `mr-17`, `agent-john`, `local-feat-hero`) */
  readonly channel: string;
  /** monotonic revision inside the channel */
  readonly revision: number;
  /** the version its blocks carry — the next release's */
  readonly version: string;
  readonly at: string;
  /** where the draft came from — rendered as a source badge */
  readonly source?: TPaletteDraftSource;
  /** human-readable title (PR/MR title or summary) */
  readonly title?: string;
  /** optional https:// link to the PR or MR */
  readonly url?: string;
  readonly branch?: string;
  readonly actor?: string;
  /** what it is for, as whoever built it said */
  readonly note?: string;
  /** the blocks it holds, by name */
  readonly blocks: readonly string[];
}

/** the drafts a tile palette of the site keeps, newest first */
export interface IPaletteDrafts {
  /** the palette's brand */
  readonly palette: string;
  readonly drafts: readonly IPaletteDraft[];
}

/** the drafts of the site's own tile palettes — what a look with draft blocks takes them from */
export const paletteDraftsToken = new ServerActionToken<
  {},
  TContentActionResult<{ palettes: IPaletteDrafts[] }>
>({ actionName: 'paletteDrafts', serverModuleName: 'content', tags: ['catalog'] });

/** a tile palette that plays a part in the workbench, as the site's catalog has it: its newest version */
export interface IPaletteRoles {
  /** the palette's brand */
  readonly palette: string;
  readonly version: string;
  /** the parts and the actions that play them — the assistant's turn, dictation, its tools, the icon drawn: `<tile>.<action>` */
  readonly workbench: TWorkbenchRoles;
}

/** what the site's icon is set from: an SVG, a picture at an address, a picture's own bytes — or none of its own any more */
export interface ISiteIconAsk {
  readonly svg?: string;
  readonly url?: string;
  /** a picture as the person's browser read it off a file: its type and its bytes, base64 */
  readonly picture?: { readonly type: string; readonly base64: string };
  readonly remove?: boolean;
}

/**
 * The site's icon set — its face in the workbench and the icon every page shows in a browser's tab
 * unless a page names its own. Kept in the site's content; the answer is its address on the site,
 * null — the site has none of its own.
 */
export const setSiteIconToken = new ServerActionToken<ISiteIconAsk, TContentActionResult<{ icon: string | null }>>({ actionName: 'toolSetSiteIcon', serverModuleName: 'content' });

/** the palettes of the site's catalog that play a part in the workbench — what its shell asks before it offers the assistant */
export const paletteRolesToken = new ServerActionToken<
  {},
  TContentActionResult<{ palettes: IPaletteRoles[] }>
>({ actionName: 'paletteRoles', serverModuleName: 'content', tags: ['catalog'] });

export const listComponentsToken = new ServerActionToken<
  { types?: string[]; refs?: string[] },
  TContentActionResult<{ components: ICatalogEntry[]; distributions?: IDistributionEntry[]; prefabs?: ILibraryPrefabEntry[] }>
>({ actionName: 'listComponents', serverModuleName: 'content', tags: ['catalog'] });

export const publishedPrefabsToken = new ServerActionToken<{}, TContentActionResult<{ namespace: string | null; prefabs: readonly { name: string; rev: number }[] }>>({ actionName: 'publishedPrefabs', serverModuleName: 'content', tags: ['pages'] });
export {
  applyPaletteUpgradeToken,
  listUpgradeBatchesToken,
  planPaletteUpgradeToken,
  rollbackUpgradeBatchToken,
} from './contentUpgradeTokens';
export type {
  IApplyUpgradeEntityRef,
  IApplyUpgradeInput,
  IListUpgradeBatchesInput,
  IPlanUpgradeInput,
  IRollbackUpgradeInput,
  IRollbackUpgradeResult,
} from './contentUpgradeTokens';
