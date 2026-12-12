// Loads managed pages, drafts, and default document versions into workspace editing sessions.
import type { DiContainer } from '@mosetta/di';
import type { TContentKind, EditingSession, IContentMutationTarget, ILoadedContent, ILoadedDraft, IPageDoc } from '@mosetta/content';
import type { ITileReference } from '@mosetta/core';
import { fullServerTileId } from '@mosetta/server-action/core';
import { ensureServerActionClient, IServerDataHandle, SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import {
  IPageListEntry,
  listPagesToken,
  loadPageDraftToken,
  loadPageToken,
  TContentActionResult,
} from '../content/contentCommon';
import type { IOpenDoc } from './workbenchAddress';
import { WorkspaceStorage } from './workspaceStorage';

type TDraftInput = { name: string; draftId: string; kind?: TContentKind };
type TDraftOutput = TContentActionResult<{ draft: ILoadedDraft<IPageDoc>; target: IContentMutationTarget }>;
type TRevisionInput = { name: string; rev?: number; kind?: TContentKind };
type TRevisionOutput = TContentActionResult<{ page: ILoadedContent<IPageDoc>; target: IContentMutationTarget }>;
type TListInput = { kind?: TContentKind };
type TListOutput = TContentActionResult<{ pages: IPageListEntry[] }>;

export type TDocumentLoadFailure = 'document' | 'draft' | 'unavailable';

export interface ILoadDocumentCallbacks {
  readonly onMissing: (reason: TDocumentLoadFailure) => void;
  readonly onSettled: () => void;
}

export interface IResolveVersionCallbacks {
  readonly onResolved: (doc: IOpenDoc) => void;
  readonly onMissing: (notInListing: boolean) => void;
}

/** Loads revisions/drafts into editing sessions and resolves unversioned page addresses via content actions. */
export class WorkspaceDocumentLoader {
  private listing: IServerDataHandle<TListOutput, TListInput> | null = null;

  constructor(
    private readonly di: DiContainer,
    private readonly reference: ITileReference,
  ) {}

  /** Loads `wanted` (revision or draft) into `session`, invoking callbacks when settled or missing. */
  load(wanted: IOpenDoc, session: EditingSession, callbacks: ILoadDocumentCallbacks): void {
    if (wanted.revision !== undefined) {
      this.loadRevision(wanted, session, callbacks);
    } else {
      this.loadDraft(wanted, session, callbacks);
    }
  }

  /** Resolves an unversioned page address to its live revision or newest draft from the site listing. */
  resolveVersion(doc: IOpenDoc, callbacks: IResolveVersionCallbacks): void {
    const listing = this.listing ?? this.handleOf<TListInput, TListOutput>(listPagesToken);
    this.listing = listing;
    let settled = false;
    listing.subscribe(() => {
      const data = listing.snapshot();
      if (data.isLoading() || settled) return;
      settled = true;
      this.listing = null;
      const entry = data.isSuccess() && data.serverData.ok ? data.serverData.pages.find((page) => page.name === doc.page) : undefined;
      const resolved = entry ? WorkspaceStorage.defaultVersionOf(entry) : null;
      if (resolved) callbacks.onResolved({ ...resolved, kind: doc.kind });
      else callbacks.onMissing(Boolean(data.isSuccess() && data.serverData.ok && !entry));
    });
    listing.snapshot().start!({ kind: doc.kind });
  }

  private loadRevision(wanted: IOpenDoc, session: EditingSession, callbacks: ILoadDocumentCallbacks): void {
    const handle = this.handleOf<TRevisionInput, TRevisionOutput>(loadPageToken);
    let settled = false;
    handle.subscribe(() => {
      const data = handle.snapshot();
      if (data.isLoading() || settled) return;
      settled = true;
      if (data.isSuccess() && data.serverData.ok) {
        const { page, target } = data.serverData;
        session.openRevision(page.name, page.rev, page.doc, wanted.kind, target);
      } else if (wanted.revision === undefined) {
        callbacks.onMissing('draft');
      } else {
        callbacks.onMissing(data.isSuccess() ? 'document' : 'unavailable');
      }
      callbacks.onSettled();
    });
    handle.snapshot().start!({ name: wanted.page, rev: wanted.revision, kind: wanted.kind });
  }

  private loadDraft(wanted: IOpenDoc, session: EditingSession, callbacks: ILoadDocumentCallbacks): void {
    const handle = this.handleOf<TDraftInput, TDraftOutput>(loadPageDraftToken);
    let settled = false;
    handle.subscribe(() => {
      const data = handle.snapshot();
      if (data.isLoading() || settled) return;
      settled = true;
      if (data.isSuccess() && data.serverData.ok) {
        const { draft, target } = data.serverData;
        session.openPage(draft.name, draft.id, draft.doc, wanted.kind, target);
      } else if (data.isSuccess() && !data.serverData.ok && data.serverData.code === 'NO_DRAFT') {
        // Either another editor published the draft or it was discarded. Refresh the quick picker
        // and ask the resource directly for its live revision, independent of the cached list.
        this.di.getByToken(SERVER_DATA_MANAGER).invalidate(listPagesToken.tags ?? []);
        this.loadRevision(wanted, session, callbacks);
        return;
      } else {
        callbacks.onMissing(data.isSuccess() ? 'document' : 'unavailable');
      }
      callbacks.onSettled();
    });
    handle.snapshot().start!({ name: wanted.page, draftId: wanted.draftId!, kind: wanted.kind });
  }

  private handleOf<TIn, TOut>(token: typeof loadPageDraftToken | typeof loadPageToken | typeof listPagesToken): IServerDataHandle<TOut, TIn> {
    ensureServerActionClient(this.di);
    return this.di.getByToken(SERVER_DATA_MANAGER).createManual<TIn, TOut>({
      fullId: fullServerTileId({
        namespace: this.reference.namespace,
        version: this.reference.version,
        name: token.serverModuleName ?? this.reference.name,
      }),
      actionName: token.actionName,
      invalidates: token.invalidates ?? [],
    });
  }
}
