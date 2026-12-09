// Keeping the DRAFT ON DISK close to the session — a service of the workbench, not of a panel.
//
// It used to be an effect inside the tree panel, which made persistence a property of a piece of
// UI: closing that tab took the layout's panel out of the tree, unmounted the module, and the
// draft quietly stopped being written. The session is shared through DI precisely because it
// belongs to no panel — whoever renders first brings it into being and everyone else pokes at it —
// and what keeps it on disk belongs at the same level.
//
// Written against the DI surface of server actions rather than the react hook: a mutation handle
// (`createManual`) is a plain subscribe/snapshot pair, and cache invalidation rides along exactly
// as it does for a panel's own mutation.
import { DiContainer, SingleDiToken } from '@mosetta/di';
import { TContentKind, EditingSession, IPageDoc } from '@mosetta/content';
import type { IContentMutationTarget } from '@mosetta/content';
import { fullServerTileId } from '@mosetta/server-action/core';
import {
  ensureServerActionClient,
  IServerDataHandle,
  SERVER_DATA_MANAGER,
} from '@mosetta/server-action/client';
import type { ITileReference } from '@mosetta/core';
import { savePageDraftToken } from './contentCommon';
import type { TContentActionResult } from './contentCommon';

/** how long the session has to stay still before the draft is worth writing */
const LULL_MS = 1000;

type TSaveInput = { name: string; target: IContentMutationTarget; draftId: string; page: IPageDoc; kind?: TContentKind };
type TSaveOutput = TContentActionResult<{ warnings: string[] }>;

export class EditingAutosave {
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** the document the request in flight is carrying — only IT can be called saved when it lands */
  private sent: IPageDoc | null = null;

  /** the seq the in-flight write was stamped with — what the session's chain advances to */
  private sentSeq = 0;

  /**
   * The SESSION the in-flight write belongs to, captured as its bound settle pair. The service
   * holds the hub's ACTIVE facade, which routes at property-access time — so a canvas switch
   * while the request is in the air must not land the answer (and the seq advance) in the other
   * canvas's session.
   */
  private sentSettle: { markSaved: EditingSession['markSaved']; markSaveFailed: EditingSession['markSaveFailed'] } | null = null;

  constructor(
    private readonly session: EditingSession,
    private readonly handle: IServerDataHandle<TSaveOutput, TSaveInput>,
  ) {
    this.session.subscribe(this.onSessionChanged);
    this.handle.subscribe(this.onSaveSettled);
  }

  /**
   * Every change re-arms the timer, so a burst of keystrokes costs ONE write, a second after the
   * last of them. A save already in flight is left alone: whatever came after it keeps the session
   * dirty, and the landing re-arms.
   */
  private readonly onSessionChanged = (): void => {
    const state = this.session.snapshot();
    if (!state.dirty || !state.doc || !state.target || this.sent) return;
    // a broken write chain (someone else saved this draft) cannot be retried into submission —
    // saving stays parked until the conflict is resolved (fork or rollback re-opens the page)
    if (state.saveFailure === 'CONFLICT') return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(this.save, LULL_MS);
  };

  private readonly save = (): void => {
    this.timer = null;
    const { doc, kind, pageName, target, draftId, seq, dirty } = this.session.snapshot();
    if (!dirty || !doc || target === null || pageName === null || draftId === null) return;
    this.sent = doc;
    // the wire copy carries the NEXT link of the draft's write chain; the working doc itself is
    // untouched (its identity is how markSaved knows what landed). A refused chain = CONFLICT.
    this.sentSeq = seq + 1;
    // capturing the bound pair NOW pins the answer to the session that sent the request
    this.sentSettle = {
      markSaved: this.session.markSaved.bind(this.session),
      markSaveFailed: this.session.markSaveFailed.bind(this.session),
    };
    this.handle.snapshot().start!({ name: pageName, target, draftId, page: { ...doc, seq: this.sentSeq }, kind });
  };

  private readonly onSaveSettled = (): void => {
    const data = this.handle.snapshot();
    if (data.isLoading() || !this.sent || !this.sentSettle) return;
    const sent = this.sent;
    const settle = this.sentSettle;
    this.sent = null;
    this.sentSettle = null;
    if (data.isError()) settle.markSaveFailed(data.serverError.code);
    else if (data.isSuccess() && !data.serverData.ok) settle.markSaveFailed(data.serverData.code);
    // …and only the document that was actually written counts as saved: the session may well have
    // moved on while the request was in the air
    else if (data.isSuccess()) settle.markSaved(sent, this.sentSeq);
    // whatever the session holds now is either newer than what landed or was never written —
    // either way the next write is scheduled by the same rule as any other change
    this.onSessionChanged();
  };
}

export const EDITING_AUTOSAVE_TOKEN = new SingleDiToken<EditingAutosave>('@mosetta/editor/editing-autosave');

/**
 * Bring the autosave into being on first use, the way the session itself is brought into being:
 * any widget that touches the session arms it, and none of them owns it. `reference` is the
 * caller's own module name — the namespace and version of the server module live there, which is
 * the one thing about a server action that a container cannot know by itself.
 */
export function ensureEditingAutosave(di: DiContainer, session: EditingSession, reference: ITileReference): void {
  if (di.hasByToken(EDITING_AUTOSAVE_TOKEN)) return;
  ensureServerActionClient(di);
  const manager = di.getByToken(SERVER_DATA_MANAGER);
  const handle = manager.createManual<TSaveInput, TSaveOutput>({
    fullId: fullServerTileId({
      namespace: reference.namespace,
      version: reference.version,
      name: savePageDraftToken.serverModuleName ?? reference.name,
    }),
    actionName: savePageDraftToken.actionName,
    invalidates: savePageDraftToken.invalidates ?? [],
  });
  di.registerValueOfToken(EDITING_AUTOSAVE_TOKEN, new EditingAutosave(session, handle));
}
