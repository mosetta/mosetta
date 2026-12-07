// Tab storage and streaming turn orchestration for the workbench assistant panel.
import type { DiContainer } from '@mosetta/di';
import { Errors } from '@mosetta/core';
import type { IRouter } from '@mosetta/runtime/client';
import { ensureServerActionClient, SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { BROWSER_FORGE_TOOLS, WorkbenchForgeBridge } from './browserForgeBridge';
import { AssistantChatModel } from './assistantChat';
import type { IChatState, TChatEvent } from './assistantChat';
import { SCOPE_PARAM, WorkbenchAddress } from './workbenchAddress';
import type { IOpenDoc } from './workbenchAddress';
import type { Workspace } from './workspace';

export { AssistantTabStorage } from './assistantTabStorage';

const MAX_TURN_ROUNDS = 32;

export interface IAssistantRouteRef {
  readonly pattern?: string | null;
  readonly path?: string | null;
}

export interface IAssistantLiveContext {
  readonly workspace: Workspace | null;
  readonly route: IAssistantRouteRef | null;
  readonly router: IRouter | null;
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
      const effect = this.handleEvent(event, options.calls);
      if (effect.pendingClient) pendingClient = effect.pendingClient;
      if (effect.changed) changed = true;
    }
    return { state, changed, pendingClient };
  }

  private handleEvent(
    event: TChatEvent,
    calls: Map<string, { name: string; args: unknown }>,
  ): { readonly changed: boolean; readonly pendingClient: IPendingClientTool | null } {
    if (event.type === 'tool') {
      calls.set(event.id, { name: event.name, args: event.args });
      return { changed: false, pendingClient: null };
    }
    if (event.type === 'client_tool') {
      return { changed: false, pendingClient: { id: event.id, name: event.name, args: event.args } };
    }
    if (event.type === 'tool_result' && event.ok && AssistantChatModel.changesContent(event.name)) {
      // Never auto-navigate away from /workbench/assistant; the person chooses when to open a card in the editor.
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

  private contextNow(): Record<string, unknown> {
    return {
      path: `${window.location.pathname}${window.location.search}`,
      scopeId: new URLSearchParams(window.location.search).get(SCOPE_PARAM) ?? 'common',
    };
  }
}
