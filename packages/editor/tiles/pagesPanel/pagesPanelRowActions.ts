// Server-action controller hook for a single route row in PagesPanel.
import { useEffect, useRef, useState } from 'react';
import { useDi } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { EServerActionStart } from '@mosetta/server-action/client';
import {
  createPageDraftToken,
  deletePageToken,
  discardPageDraftToken,
  forkPageDraftToken,
  IPageDraftListItem,
  loadPageDraftToken,
  movePageToken,
  publishPageToken,
} from '../content/contentCommon';
import { noticesOf } from '../content/editingNotices';
import { PagesPanelModel } from './pagesPanelModel';
import type { IEntityWords, IPanelBusy, IRouteVm } from './pagesPanelModel';
import type { IDocOpener } from './pagesPanelOpener';

export interface IRouteRowController {
  readonly busy: boolean;
  readonly deleteArmed: string | null;
  readonly confirmingDelete: boolean;
  readonly moving: boolean;
  readonly publishingDraft: IPageDraftListItem | null;
  readonly moveLoading: boolean;
  readonly publishLoading: boolean;
  readonly removeLoading: boolean;
  readonly moveError: string | null;
  readonly publishError: string | null;
  readonly publishDataError: string | null;
  readonly publishModalError: string | null;
  readonly removeError: string | null;
  setConfirmingDelete(open: boolean): void;
  setMoving(open: boolean): void;
  setPublishingDraft(draft: IPageDraftListItem | null): void;
  cloneRev(rev: number): void;
  cloneDraft(draftId: string): void;
  handleDiscardClick(draftId: string): void;
  confirmMove(scopeId: string, newName: string): void;
  confirmPublish(title: string): void;
  confirmDelete(): void;
}

interface IActionStateLike {
  isLoading(): boolean;
  isSuccess(): boolean;
  isError(): boolean;
  readonly serverData?: { readonly ok: boolean; readonly code?: string };
  readonly serverError?: { readonly code: string };
}

function actionErrorCode(action: IActionStateLike): string | null {
  if (action.isError()) return action.serverError?.code ?? null;
  if (action.isSuccess() && action.serverData && !action.serverData.ok) return action.serverData.code ?? null;
  return null;
}

function usePanelBusyTracker(actions: readonly IActionStateLike[], busy: boolean, busyPanel: IPanelBusy): void {
  const inFlight = useRef(new Set<number>());
  useEffect(() => {
    const wasBusy = inFlight.current.size > 0;
    actions.forEach((action, i) => {
      if (action.isLoading()) inFlight.current.add(i);
    });
    if (!wasBusy && busy) busyPanel.begin();
    if (wasBusy && !busy) {
      const changed = [...inFlight.current].some((i) => {
        const done = actions[i];
        return done.isSuccess() && Boolean(done.serverData?.ok);
      });
      inFlight.current.clear();
      busyPanel.end(changed);
    }
  });
  useEffect(() => () => {
    if (inFlight.current.size > 0) busyPanel.end(false);
  }, []);
}

interface IPublishActionLike extends IActionStateLike {
  readonly serverData?: { readonly ok: boolean; readonly code?: string; readonly issues?: readonly string[] };
}

function publishErrorsOf(
  publish: IPublishActionLike,
  retiringId: string | null,
): { publishError: string | null; publishDataError: string | null; publishModalError: string | null } {
  const publishError = publish.isError() ? (publish.serverError?.code ?? null) : null;
  const data = publish.isSuccess() ? publish.serverData : undefined;
  const publishDataError = data && !data.ok ? (data.code ?? null) : null;
  const publishModalError = publishError ?? (data && !data.ok && retiringId === null
    ? [data.code ?? '', ...(data.issues ?? [])].join('\n')
    : null);
  return { publishError, publishDataError, publishModalError };
}

export function useRouteRowActions(options: {
  readonly words: IEntityWords;
  readonly route: IRouteVm;
  readonly busyPanel: IPanelBusy;
  readonly opener: IDocOpener;
}): IRouteRowController {
  const { words, route, busyPanel, opener } = options;
  const { entity, pattern } = route;
  const { kind, noun } = words;
  const notices = noticesOf(useDi(DI_CONTAINER_TOKEN));
  const createDraft = useServerAction({ token: createPageDraftToken, start: EServerActionStart.START_MANUAL });
  const publish = useServerAction({ token: publishPageToken, start: EServerActionStart.START_MANUAL });
  const discard = useServerAction({ token: discardPageDraftToken, start: EServerActionStart.START_MANUAL });
  const loadForFork = useServerAction({ token: loadPageDraftToken, start: EServerActionStart.START_MANUAL });
  const fork = useServerAction({ token: forkPageDraftToken, start: EServerActionStart.START_MANUAL });
  const remove = useServerAction({ token: deletePageToken, start: EServerActionStart.START_MANUAL });
  const move = useServerAction({ token: movePageToken, start: EServerActionStart.START_MANUAL });

  const tracked: readonly IActionStateLike[] = [createDraft, publish, discard, fork, remove, move];
  const busy = tracked.some((a) => a.isLoading());
  usePanelBusyTracker(tracked, busy, busyPanel);

  const [deleteArmed, setDeleteArmed] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [moving, setMoving] = useState(false);
  const [publishingDraft, setPublishingDraft] = useState<IPageDraftListItem | null>(null);
  const forkingRef = useRef<string | null>(null);
  const retiringRef = useRef<string | null>(null);

  useEffect(() => {
    if (createDraft.isSuccess() && createDraft.serverData.ok) opener.openDraft(entity.name, createDraft.serverData.draftId);
  }, [createDraft]);
  useEffect(() => {
    if (loadForFork.isSuccess() && loadForFork.serverData.ok && forkingRef.current === loadForFork.serverData.draft.id) {
      forkingRef.current = null;
      fork.start!({ name: entity.name, target: entity.target, page: loadForFork.serverData.draft.doc, kind });
    }
  }, [loadForFork]);
  useEffect(() => {
    if (!remove.isSuccess() || !remove.serverData.ok) return;
    setConfirmingDelete(false);
    opener.closeDocsOf(entity.name);
    notices?.show('delete', `Deleted the ${noun} ${pattern} with every revision and draft`);
  }, [remove]);
  useEffect(() => {
    if (!move.isSuccess() || !move.serverData.ok) return;
    setMoving(false);
    opener.closeDocsOf(entity.name);
    notices?.show('move', `Moved the ${noun} ${pattern}`);
  }, [move]);
  useEffect(() => {
    if (!retiringRef.current || !discard.isSuccess() || !discard.serverData.ok) return;
    const gone = entity.drafts.find((draft) => draft.id === retiringRef.current);
    opener.retireDraft(entity.name, retiringRef.current);
    retiringRef.current = null;
    notices?.show('delete', `Discarded the draft ${gone ? PagesPanelModel.draftLabel(gone) : ''} of ${pattern}`.replace('  ', ' '));
  }, [discard]);
  useEffect(() => {
    if (!retiringRef.current || !publish.isSuccess() || !publish.serverData.ok) return;
    opener.retireDraft(entity.name, retiringRef.current, publish.serverData.live);
    retiringRef.current = null;
    setPublishingDraft(null);
  }, [publish]);

  const { publishError, publishDataError, publishModalError } = publishErrorsOf(publish, retiringRef.current);
  const target = { name: entity.name, target: entity.target, kind };
  return {
    busy, deleteArmed, confirmingDelete, moving, publishingDraft,
    moveLoading: move.isLoading(), publishLoading: publish.isLoading(), removeLoading: remove.isLoading(),
    moveError: actionErrorCode(move), publishError, publishDataError, publishModalError, removeError: actionErrorCode(remove),
    setConfirmingDelete, setMoving, setPublishingDraft,
    cloneRev: (rev) => createDraft.start!({ ...target, fromRev: rev }),
    cloneDraft: (draftId) => {
      forkingRef.current = draftId;
      loadForFork.start!({ name: entity.name, draftId, kind });
    },
    handleDiscardClick: (draftId) => {
      if (deleteArmed !== draftId) return setDeleteArmed(draftId);
      setDeleteArmed(null);
      retiringRef.current = draftId;
      discard.start!({ ...target, draftId });
    },
    confirmMove: (scopeId, newName) => move.start!({ ...target, scopeId, newName }),
    confirmPublish: (title) => {
      if (!publishingDraft) return;
      retiringRef.current = publishingDraft.id;
      publish.start!({ ...target, draftId: publishingDraft.id, title });
    },
    confirmDelete: () => remove.start!(target),
  };
}
