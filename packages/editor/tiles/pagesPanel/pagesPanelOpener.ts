// Document opening and session-retirement hook for PagesPanel.
import { useEffect } from 'react';
import { useDi, useDiOptional, useRoute } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { EServerActionStart } from '@mosetta/server-action/client';
import { TContentKind, EditingSession, editingSessionHubOf } from '@mosetta/content';
import { loadPageDraftToken, loadPageToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';
import { WORKSPACE_TOKEN } from '../workbench/workspace';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import type { IOpenDoc } from '../workbench/workbenchAddress';
import { useSelectedScope } from '../workbench/selectedScope';

export interface IDocOpener {
  openDraft(name: string, draftId: string): void;
  openRevision(name: string, rev: number): void;
  closeDocsOf(name: string): void;
  retireDraft(name: string, draftId: string, live?: number): void;
}

export function useDocOpener(kind: TContentKind): IDocOpener {
  const scopeId = useSelectedScope();
  const load = useServerAction({ token: loadPageDraftToken, start: EServerActionStart.START_MANUAL });
  const loadRev = useServerAction({ token: loadPageToken, start: EServerActionStart.START_MANUAL });
  const { session } = useEditingSession();
  const hub = editingSessionHubOf(useDi(DI_CONTAINER_TOKEN));
  const workspace = useDiOptional(WORKSPACE_TOKEN);
  const router = useDiOptional(ROUTER_TOKEN);
  const route = useRoute();

  const moveToEditor = route && router?.active
    ? (doc: IOpenDoc): void => {
      const base = WorkbenchAddress.basePathOf(route.pattern ?? null, route.path ?? '/');
      const { pathname, version } = WorkbenchAddress.pathOfView(base, { view: 'editor', ...doc });
      const query = new URLSearchParams(version).toString();
      void router.navigate(WorkbenchAddress.scopeHref(query ? `${pathname}?${query}` : pathname, scopeId));
    }
    : null;

  const heldSessions = (): EditingSession[] => (hub
    ? hub.keys().map((key) => hub.peek(key)).filter((s): s is EditingSession => s !== null)
    : [session]);

  const openDraft = (name: string, draftId: string): void => {
    if (workspace) {
      workspace.open({ kind, page: name, draftId });
      return;
    }
    if (moveToEditor) {
      moveToEditor({ kind, page: name, draftId });
      return;
    }
    if (session.snapshot().draftId === draftId) return;
    const loaded = load.isSuccess() && load.serverData.ok ? load.serverData : null;
    if (loaded && loaded.draft.name === name && loaded.draft.id === draftId) {
      session.openPage(loaded.draft.name, loaded.draft.id, loaded.draft.doc, kind, loaded.target);
    } else {
      load.start!({ name, draftId, kind });
    }
  };

  const openRevision = (name: string, rev: number): void => {
    if (workspace) {
      workspace.open({ kind, page: name, revision: rev });
      return;
    }
    if (moveToEditor) {
      moveToEditor({ kind, page: name, revision: rev });
      return;
    }
    const held = session.snapshot();
    if (held.kind === kind && held.pageName === name && held.revision === rev) return;
    const loaded = loadRev.isSuccess() && loadRev.serverData.ok ? loadRev.serverData : null;
    if (loaded && loaded.page.name === name && loaded.page.rev === rev) {
      session.openRevision(loaded.page.name, loaded.page.rev, loaded.page.doc, kind, loaded.target);
    } else {
      loadRev.start!({ name, rev, kind });
    }
  };

  const closeDocsOf = (name: string): void => {
    for (const s of heldSessions()) {
      const state = s.snapshot();
      if (state.kind === kind && state.pageName === name) s.closePage();
    }
    workspace?.forget({ kind, page: name });
  };

  const retireDraft = (name: string, draftId: string, live?: number): void => {
    for (const s of heldSessions()) {
      const state = s.snapshot();
      if (state.kind !== kind || state.pageName !== name || state.draftId !== draftId) continue;
      if (live !== undefined && state.doc) s.openRevision(name, live, state.doc, kind, state.target);
      else s.closePage();
    }
  };

  useEffect(() => {
    if (workspace) return;
    if (load.isSuccess() && load.serverData.ok) {
      const { draft, target } = load.serverData;
      session.openPage(draft.name, draft.id, draft.doc, kind, target);
    }
  }, [load, session]);

  useEffect(() => {
    if (workspace) return;
    if (loadRev.isSuccess() && loadRev.serverData.ok) {
      const { page, target } = loadRev.serverData;
      session.openRevision(page.name, page.rev, page.doc, kind, target);
    }
  }, [loadRev, session]);

  return { openDraft, openRevision, closeDocsOf, retireDraft };
}
