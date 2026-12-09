// The CONFLICT interceptor: when a save is refused because the draft's write chain moved on
// (someone else saved this draft — code CONFLICT, 412 at the trust boundary), the autosave parks
// itself and this service raises a modal over the workbench: FORK the local copy into a fresh
// draft, or ROLL BACK to what the store holds. A service of the workbench like the autosave and
// the notices — owned by no panel, plain DOM on the body, armed only in the real workbench.
import { DiContainer, SingleDiToken } from '@mosetta/di';
import { TContentKind, EditingSession, ILoadedDraft, IPageDoc } from '@mosetta/content';
import type { IContentMutationTarget } from '@mosetta/content';
import { PREVIEW_TYPE_TOKEN } from '@mosetta/runtime/client';
import { fullServerTileId } from '@mosetta/server-action/core';
import {
  ensureServerActionClient,
  IServerDataHandle,
  SERVER_DATA_MANAGER,
} from '@mosetta/server-action/client';
import type { ITileReference } from '@mosetta/core';
import { forkPageDraftToken, loadPageDraftToken } from './contentCommon';
import type { TContentActionResult } from './contentCommon';
import { EditingNotices, noticesOf } from './editingNotices';

type TForkInput = { name: string; target: IContentMutationTarget; page: IPageDoc; kind?: TContentKind };
type TForkOutput = TContentActionResult<{ draftId: string; target: IContentMutationTarget }>;
type TReloadInput = { name: string; draftId: string; kind?: TContentKind };
type TReloadOutput = TContentActionResult<{ draft: ILoadedDraft<IPageDoc>; target: IContentMutationTarget }>;

export interface IEditingConflictsDeps {
  readonly session: EditingSession;
  readonly fork: IServerDataHandle<TForkOutput, TForkInput>;
  readonly reload: IServerDataHandle<TReloadOutput, TReloadInput>;
  readonly notices: EditingNotices | null;
}

const STYLE = `
.mosetta-conflict { position: fixed; inset: 0; z-index: 2147483090; display: flex; align-items: center;
  justify-content: center; background: rgb(24 24 27 / 45%); }
.mosetta-conflict__card { width: 380px; max-width: calc(100vw - 48px); padding: 20px; border-radius: 8px;
  background: #ffffff; color: #18181b; font: 13px/1.55 ui-sans-serif, system-ui, sans-serif;
  box-shadow: 0 12px 32px rgb(0 0 0 / 25%); }
.mosetta-conflict__title { margin: 0 0 8px; font-size: 14px; font-weight: 600; }
.mosetta-conflict__text { margin: 0 0 16px; color: #3f3f46; }
.mosetta-conflict__actions { display: flex; gap: 8px; justify-content: flex-end; }
.mosetta-conflict__button { padding: 6px 12px; border: 1px solid #d4d4d8; border-radius: 6px;
  background: #ffffff; color: #18181b; font: inherit; cursor: pointer; }
.mosetta-conflict__button:hover { background: #f4f4f5; }
.mosetta-conflict__button--fork { border-color: #2563eb; background: #2563eb; color: #ffffff; }
.mosetta-conflict__button--fork:hover { background: #1d4ed8; }
.mosetta-conflict__error { margin: 12px 0 0; color: #dc2626; }
`;

export class EditingConflicts {
  private overlay: HTMLElement | null = null;

  private errorLine: HTMLElement | null = null;

  private forkInFlight = false;

  private reloadInFlight = false;

  private loadingFork = false;

  /** the SESSION the in-flight resolution belongs to — the facade routes at access time, and a
   * canvas switch mid-request must not open the result into the other canvas's session */
  private resolveInto: { openPage: EditingSession['openPage']; pageName: string; kind: TContentKind } | null = null;

  private readonly session: EditingSession;

  private readonly fork: IServerDataHandle<TForkOutput, TForkInput>;

  private readonly reload: IServerDataHandle<TReloadOutput, TReloadInput>;

  private readonly notices: EditingNotices | null;

  constructor(deps: IEditingConflictsDeps) {
    this.session = deps.session;
    this.fork = deps.fork;
    this.reload = deps.reload;
    this.notices = deps.notices;
    this.session.subscribe(this.onSessionChanged);
    this.fork.subscribe(this.onForkSettled);
    this.reload.subscribe(this.onReloadSettled);
  }

  private readonly onSessionChanged = (): void => {
    const state = this.session.snapshot();
    if (state.saveFailure === 'CONFLICT' && state.doc && state.pageName !== null && state.draftId !== null) {
      this.show();
      return;
    }
    // any resolution clears the failure (openPage resets it) — the modal must follow
    if (state.saveFailure !== 'CONFLICT') this.hide();
  };

  private readonly onFork = (): void => {
    if (this.forkInFlight || this.reloadInFlight) return;
    const { kind, pageName, target, doc } = this.session.snapshot();
    if (pageName === null || !target || !doc) return;
    this.forkInFlight = true;
    this.resolveInto = { openPage: this.session.openPage.bind(this.session), pageName, kind };
    this.fork.snapshot().start!({ name: pageName, target, page: doc, kind });
  };

  private readonly onRollback = (): void => {
    if (this.reloadInFlight || this.forkInFlight) return;
    const { kind, pageName, draftId } = this.session.snapshot();
    if (pageName === null || draftId === null) return;
    this.reloadInFlight = true;
    this.loadingFork = false;
    this.resolveInto = { openPage: this.session.openPage.bind(this.session), pageName, kind };
    this.reload.snapshot().start!({ name: pageName, draftId, kind });
  };

  private readonly onForkSettled = (): void => {
    const data = this.fork.snapshot();
    if (data.isLoading() || !this.forkInFlight) return;
    this.forkInFlight = false;
    if (data.isSuccess()) {
      if (!data.serverData.ok) {
        this.showError(data.serverData.code);
        return;
      }
      if (this.resolveInto) {
        const { draftId } = data.serverData;
        // The mutation returns no document. Opening the copy is an independent authorized read.
        this.loadingFork = true;
        this.reloadInFlight = true;
        this.reload.snapshot().start!({ name: this.resolveInto.pageName, draftId, kind: this.resolveInto.kind });
      }
      return;
    }
    if (data.isError()) this.showError(data.serverError.code);
  };

  private readonly onReloadSettled = (): void => {
    const data = this.reload.snapshot();
    if (data.isLoading() || !this.reloadInFlight) return;
    this.reloadInFlight = false;
    if (data.isSuccess()) {
      if (!data.serverData.ok) {
        // the draft may be GONE (someone published or discarded it) — nothing to roll back onto
        this.showError(data.serverData.code === 'NO_DRAFT'
          ? 'the draft is gone from the store — fork your copy instead'
          : data.serverData.code);
        return;
      }
      if (this.resolveInto) {
        const { draft, target } = data.serverData;
        this.resolveInto.openPage(draft.name, draft.id, draft.doc, this.resolveInto.kind, target);
        this.notices?.show(this.loadingFork ? 'fork' : 'undo', this.loadingFork ? 'Forked into your own draft' : 'Rolled back to the saved draft');
      }
      return;
    }
    if (data.isError()) this.showError(data.serverError.code);
  };

  private show(): void {
    if (this.overlay?.isConnected) return;
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.appendChild(style);

    this.overlay = document.createElement('div');
    this.overlay.className = 'mosetta-conflict';
    this.overlay.setAttribute('data-test-id', 'conflict-modal');

    const card = document.createElement('div');
    card.className = 'mosetta-conflict__card';
    const title = document.createElement('p');
    title.className = 'mosetta-conflict__title';
    title.textContent = 'This draft was saved by someone else';
    const text = document.createElement('p');
    text.className = 'mosetta-conflict__text';
    text.textContent = 'Your copy and the stored draft have diverged. Fork to keep working on your own copy, '
      + 'or roll back to the stored draft — your unsaved changes will be lost.';

    const actions = document.createElement('div');
    actions.className = 'mosetta-conflict__actions';
    const rollback = document.createElement('button');
    rollback.type = 'button';
    rollback.className = 'mosetta-conflict__button';
    rollback.setAttribute('data-test-id', 'conflict-rollback-button');
    rollback.textContent = 'Roll back my changes';
    rollback.addEventListener('click', this.onRollback);
    const forkButton = document.createElement('button');
    forkButton.type = 'button';
    forkButton.className = 'mosetta-conflict__button mosetta-conflict__button--fork';
    forkButton.setAttribute('data-test-id', 'conflict-fork-button');
    forkButton.textContent = 'Fork my copy';
    forkButton.addEventListener('click', this.onFork);
    actions.append(rollback, forkButton);

    this.errorLine = document.createElement('p');
    this.errorLine.className = 'mosetta-conflict__error';
    this.errorLine.setAttribute('data-test-id', 'conflict-error');
    this.errorLine.style.display = 'none';

    card.append(title, text, actions, this.errorLine);
    this.overlay.appendChild(card);
    document.body.appendChild(this.overlay);
  }

  private showError(message: string): void {
    if (!this.errorLine) return;
    this.errorLine.textContent = message;
    this.errorLine.style.display = 'block';
  }

  private hide(): void {
    this.overlay?.remove();
    this.overlay = null;
    this.errorLine = null;
  }
}

export const EDITING_CONFLICTS_TOKEN = new SingleDiToken<EditingConflicts>('@mosetta/editor/editing-conflicts');

/**
 * Armed the way the autosave is (whichever widget touches the session first), and only in the
 * real workbench: a palette specimen never saves, so it can never conflict — but its window is
 * the editor's, and a modal from a demo would cover the real work.
 */
export function ensureEditingConflicts(di: DiContainer, session: EditingSession, reference: ITileReference): void {
  if (typeof window === 'undefined') return;
  if (di.hasByToken(EDITING_CONFLICTS_TOKEN)) return;
  if (di.hasByToken(PREVIEW_TYPE_TOKEN) && di.getByToken(PREVIEW_TYPE_TOKEN) !== null) return;
  ensureServerActionClient(di);
  const manager = di.getByToken(SERVER_DATA_MANAGER);
  const moduleOf = (name: string | undefined) => fullServerTileId({
    namespace: reference.namespace,
    version: reference.version,
    name: name ?? reference.name,
  });
  const fork = manager.createManual<TForkInput, TForkOutput>({
    fullId: moduleOf(forkPageDraftToken.serverModuleName),
    actionName: forkPageDraftToken.actionName,
    invalidates: forkPageDraftToken.invalidates ?? [],
  });
  const reload = manager.createManual<TReloadInput, TReloadOutput>({
    fullId: moduleOf(loadPageDraftToken.serverModuleName),
    actionName: loadPageDraftToken.actionName,
    invalidates: loadPageDraftToken.invalidates ?? [],
  });
  di.registerValueOfToken(EDITING_CONFLICTS_TOKEN, new EditingConflicts({ session, fork, reload, notices: noticesOf(di) }));
}
