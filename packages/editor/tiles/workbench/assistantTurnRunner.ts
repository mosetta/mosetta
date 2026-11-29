// Tab storage and streaming turn orchestration for the workbench assistant panel.
import type { DiContainer } from '@mosetta/di';
import { editingSessionHubOf, ensureEditingSession } from '@mosetta/content';
import type { TContentKind, EditingSession, ILoadedDraft, IPageDoc } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import type { IRouter } from '@mosetta/runtime/client';
import { ensureServerActionClient, SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { BROWSER_FORGE_TOOLS, WorkbenchForgeBridge } from './browserForgeBridge';
import { AssistantChatModel } from './assistantChat';
import type { IChatState, IDraftTouched, TChatEvent } from './assistantChat';
import { SCOPE_PARAM, WorkbenchAddress } from './workbenchAddress';
import type { IOpenDoc } from './workbenchAddress';
import type { IWorkspaceState, Workspace } from './workspace';

export { AssistantTabStorage } from './assistantTabStorage';

const HELD_WAIT_MS = 5000;
const HELD_POLL_MS = 150;
const MAX_TURN_ROUNDS = 32;

export interface IAssistantRouteRef {
  readonly pattern?: string | null;
  readonly path?: string | null;
}

export interface IAssistantLiveContext {
  readonly workspace: Workspace | null;
  readonly route: IAssistantRouteRef | null;
  readonly router: IRouter | null;
  readonly placement: 'bottom' | 'tree' | 'studio';
}

export interface IRunTurnOptions {
  readonly endpoint: string;
  readonly initialState: IChatState;
  readonly message: string;
  readonly onboarding: boolean;
  readonly signal: AbortSignal;
  readonly onState: (next: IChatState) => void;
}

interface IPendingClientTool {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
}

/** Runs streaming assistant turns, bridges local browser-forge tools, and syncs touched drafts into canvases. */
export class AssistantTurnRunner {
  private forgeBridge: WorkbenchForgeBridge | null = null;

  constructor(
    private readonly di: DiContainer,
    private readonly contentId: string,
    private readonly liveContext: () => IAssistantLiveContext,
  ) {}

  dispose(): void {
    this.forgeBridge?.dispose();
    this.forgeBridge = null;
  }

  /** Opens a draft in front of the person (as a tab in the editor or by navigating to the editor page). */
  openDraft(doc: IOpenDoc): void {
    const { workspace: tabs, route: at, router: moves } = this.liveContext();
    if (tabs) {
      tabs.open(doc);
      return;
    }
    if (!at || !moves?.active) return;
    const { pathname, version } = WorkbenchAddress.pathOfView(WorkbenchAddress.basePathOf(at.pattern ?? null, at.path ?? '/'), { view: 'editor', ...doc });
    const query = new URLSearchParams(version).toString();
    void moves.navigate(query ? `${pathname}?${query}` : pathname);
  }

  /** Executes a complete multi-round streaming assistant turn and returns the final state plus whether content changed. */
  async runTurn(options: IRunTurnOptions): Promise<{ readonly state: IChatState; readonly changed: boolean }> {
    let state = options.initialState;
    const calls = new Map<string, { name: string; args: unknown }>();
    let changed = false;
    try {
      const bridge = this.forgeBridge ?? (this.forgeBridge = new WorkbenchForgeBridge());
      const advertisedTools = (await bridge.probe()) ? BROWSER_FORGE_TOOLS : undefined;
      let nextBody = this.buildTurnBody({ history: state.history, text: options.message, onboarding: options.onboarding, advertisedTools });
      for (let round = 0; round < MAX_TURN_ROUNDS; round++) {
        const roundResult = await this.streamRound({ endpoint: options.endpoint, body: nextBody, signal: options.signal, state, calls, onState: options.onState });
        state = roundResult.state;
        changed = changed || roundResult.changed;
        if (!roundResult.pendingClient) break;
        const outcome = await bridge.run(roundResult.pendingClient.name, roundResult.pendingClient.args);
        const resume = outcome.handled
          ? { callId: roundResult.pendingClient.id, name: roundResult.pendingClient.name, ok: outcome.ok, text: outcome.text }
          : { callId: roundResult.pendingClient.id, name: roundResult.pendingClient.name, fallback: true };
        nextBody = this.buildTurnBody({ history: state.history, onboarding: options.onboarding, advertisedTools, resume });
      }
    } catch (error) {
      if (!options.signal.aborted) {
        state = AssistantChatModel.reduce(state, { type: 'error', message: `the conversation broke off: ${Errors.toError(error).message}` });
        options.onState(state);
      }
    } finally {
      if (state.live) {
        state = { ...state, live: null };
        options.onState(state);
      }
      if (changed) {
        ensureServerActionClient(this.di);
        this.di.getByToken(SERVER_DATA_MANAGER).invalidate(['pages']);
      }
    }
    return { state, changed };
  }

  private async streamRound(options: {
    readonly endpoint: string;
    readonly body: Record<string, unknown>;
    readonly signal: AbortSignal;
    readonly state: IChatState;
    readonly calls: Map<string, { name: string; args: unknown }>;
    readonly onState: (next: IChatState) => void;
  }): Promise<{ readonly state: IChatState; readonly changed: boolean; readonly pendingClient: IPendingClientTool | null }> {
    let state = options.state;
    let changed = false;
    const res = await fetch(options.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(options.body),
      signal: options.signal,
    });
    if (!res.ok || !res.body) {
      const failure = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      state = AssistantChatModel.reduce(state, { type: 'error', message: failure?.error?.message ?? `the assistant answered ${res.status}` });
      options.onState(state);
      return { state, changed: false, pendingClient: null };
    }
    let pendingClient: IPendingClientTool | null = null;
    for await (const event of AssistantChatModel.events(res.body)) {
      state = AssistantChatModel.reduce(state, event);
      options.onState(state);
      const effect = await this.handleEvent(event, options.calls);
      if (effect.pendingClient) pendingClient = effect.pendingClient;
      if (effect.changed) changed = true;
    }
    return { state, changed, pendingClient };
  }

  private async handleEvent(
    event: TChatEvent,
    calls: Map<string, { name: string; args: unknown }>,
  ): Promise<{ readonly changed: boolean; readonly pendingClient: IPendingClientTool | null }> {
    if (event.type === 'tool') {
      calls.set(event.id, { name: event.name, args: event.args });
      this.aboutToTouch(event.name, event.args);
      return { changed: false, pendingClient: null };
    }
    if (event.type === 'client_tool') {
      return { changed: false, pendingClient: { id: event.id, name: event.name, args: event.args } };
    }
    if (event.type === 'tool_result' && event.ok && AssistantChatModel.changesContent(event.name)) {
      const call = calls.get(event.id);
      await this.follow(call ? AssistantChatModel.draftTouched(call.name, call.args, event.text) : null, event.text);
      return { changed: true, pendingClient: null };
    }
    return { changed: false, pendingClient: null };
  }

  private buildTurnBody(options: {
    readonly history: readonly unknown[];
    readonly text?: string;
    readonly onboarding: boolean;
    readonly advertisedTools: readonly string[] | undefined;
    readonly resume?: Record<string, unknown>;
  }): Record<string, unknown> {
    return {
      history: options.history,
      input: {
        ...(options.text !== undefined ? { text: options.text } : {}),
        context: this.contextNow(),
        ...(options.onboarding ? { onboarding: true } : {}),
        ...(options.advertisedTools ? { clientTools: options.advertisedTools } : {}),
        ...(options.resume ? { resume: options.resume } : {}),
      },
    };
  }

  private sessionsOn(kind: TContentKind, name: string, draftId: string): EditingSession[] {
    const hub = editingSessionHubOf(this.di);
    const tabs: readonly IWorkspaceState['tabs'][number][] = this.liveContext().workspace?.snapshot().tabs ?? [];
    const sessions: EditingSession[] = hub
      ? tabs.map((tab) => hub.peek(tab.id)).filter((session): session is EditingSession => session !== null)
      : [ensureEditingSession(this.di)];
    return sessions.filter((session) => {
      const state = session.snapshot();
      return state.kind === kind && state.pageName === name && state.draftId === draftId;
    });
  }

  private async reload(touched: IDraftTouched, select: string | null): Promise<boolean> {
    const holding = this.sessionsOn(touched.kind, touched.name, touched.draftId);
    if (!holding.length) return false;
    const clean = holding.filter((session) => !session.snapshot().dirty);
    if (!clean.length) return true;
    const res = await fetch(`/api/server-action/${this.contentId}/loadPageDraft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ name: touched.name, draftId: touched.draftId, kind: touched.kind }),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; draft?: ILoadedDraft<IPageDoc> } | null;
    if (!body?.ok || !body.draft) return true;
    for (const session of clean) {
      session.openPage(touched.name, touched.draftId, body.draft.doc, touched.kind);
      if (select) session.selectNode(select);
    }
    return true;
  }

  private aboutToTouch(name: string, args: unknown): void {
    const node = AssistantChatModel.nodeOfCall(name, args);
    const a = args as { name?: unknown; draftId?: unknown; kind?: unknown };
    if (!node || typeof a.name !== 'string' || typeof a.draftId !== 'string') return;
    for (const session of this.sessionsOn(a.kind === 'prefabs' ? 'prefabs' : 'pages', a.name, a.draftId)) session.selectNode(node);
  }

  private async follow(touched: IDraftTouched | null, result: string): Promise<void> {
    if (!touched || this.liveContext().placement === 'studio') return;
    const doc = { kind: touched.kind, page: touched.name, draftId: touched.draftId };
    if (touched.fresh) {
      this.openDraft(doc);
      return;
    }
    const select = AssistantChatModel.touchedNodes(result)[0] ?? null;
    if (await this.reload(touched, select)) return;
    this.openDraft(doc);
    void (async () => {
      for (let waited = 0; waited < HELD_WAIT_MS; waited += HELD_POLL_MS) {
        await new Promise((resolve) => setTimeout(resolve, HELD_POLL_MS));
        if (this.sessionsOn(touched.kind, touched.name, touched.draftId).length) {
          await this.reload(touched, select);
          return;
        }
      }
    })();
  }

  private contextNow(): Record<string, unknown> {
    const active = editingSessionHubOf(this.di)?.active.snapshot();
    return {
      path: `${window.location.pathname}${window.location.search}`,
      scopeId: new URLSearchParams(window.location.search).get(SCOPE_PARAM) ?? 'common',
      ...(active?.pageName ? {
        selection: {
          kind: active.kind,
          page: active.pageName,
          ...(active.draftId ? { draftId: active.draftId } : {}),
          ...(active.selectedNodeId ? { node: active.selectedNodeId } : {}),
        },
      } : {}),
    };
  }
}
