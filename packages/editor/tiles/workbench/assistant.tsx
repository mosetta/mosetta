/**
 * @ui-surface workbench.assistant — Floating and routed AI assistant drawer inside Workbench
 * @ui-case workbench.assistant.drawer-chat-and-history [browser] — Floating assistant drawer folds, answers prompts, opens History, starts New chat, and reopens via shortcut
 * @ui-case workbench.assistant.onboarding-build [browser] — Live onboarding assistant builds and publishes initial site from /workbench/assistant
 */
// The ASSISTANT of the workbench: an island over Home, lists, or the editor — or its own studio
// room beside the live stage — streaming turns through AssistantTurnRunner.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useComponent, useDi, useDiOptional, useRoute } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { fullServerTileId } from '@mosetta/server-action/core';
import { useServerActionCall } from '@mosetta/react/server-action';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { IComposerHandle } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import { keepConversationToken } from '../memory/memoryCommon';
import { PaletteRoleActions } from './paletteRoles';
import { WORKSPACE_TOKEN } from './workspace';
import { AssistantChatModel, AssistantChatPresenter, EMPTY_CHAT } from './assistantChat';
import type { IChatState } from './assistantChat';
import { AssistantStageModel } from './assistantStage';
import { AssistantStage } from './assistantStageView';
import { AssistantHistory, OnboardingLine } from './assistantMessages';
import type { IOnboardingLine } from './assistantMessages';
import { AssistantComposerForm, AssistantHeader, AssistantMessageList } from './assistantPanelParts';
import type { IAssistantHost, IAssistantPanelProps, TAssistantPlacement } from './assistantPanelParts';
import { AssistantTabStorage, AssistantTurnRunner } from './assistantTurnRunner';
import './assistant.css';

export type { IAssistantHost, IAssistantPanelProps, IOnboardingLine, TAssistantPlacement };

function useAssistantController({ placement, host, onWorking, starter, onboarding }: {
  placement: TAssistantPlacement;
  host: IAssistantHost;
  onWorking: (working: boolean) => void;
  starter?: string | null;
  onboarding?: IOnboardingLine | null;
}) {
  const keep = useServerActionCall(keepConversationToken);
  const di = useDi(DI_CONTAINER_TOKEN);
  const workspace = useDiOptional(WORKSPACE_TOKEN) ?? null;
  const router = useDiOptional(ROUTER_TOKEN) ?? null;
  const route = useRoute() ?? null;
  const reference = useComponent().reference;
  const contentId = fullServerTileId({ namespace: reference.namespace, version: reference.version, name: 'content' });
  const liveCtx = useRef({ workspace, route, router, placement });
  liveCtx.current = { workspace, route, router, placement };
  const runner = useMemo(() => new AssistantTurnRunner(di, contentId, () => liveCtx.current), [di, contentId]);
  useEffect(() => () => runner.dispose(), [runner]);

  const [chat, setChat] = useState<IChatState>(AssistantTabStorage.read);
  const [draft, setDraft] = useState('');
  const [dictating, setDictating] = useState(false);
  const [working, setWorking] = useState(false);
  const [folded, setFolded] = useState(false);
  const [history, setHistory] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const composer = useRef<IComposerHandle>(null);
  const transcribe = useMemo(() => (host.transcribeAction ? PaletteRoleActions.transcribe(host.transcribeAction) : null), [host.transcribeAction]);

  useEffect(() => AssistantTabStorage.write(chat), [chat]);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [chat.items, chat.live, folded]);
  useEffect(() => onWorking(working), [working, onWorking]);

  const send = useCallback(async (typed: string, task?: string): Promise<void> => {
    if (working) return;
    const message = (!task && composer.current ? await composer.current.finish() : typed).trim();
    if (!message) return;
    if (!task) setDraft('');
    setFolded(false);
    setWorking(true);
    const controller = new AbortController();
    abort.current = controller;
    const baseState = AssistantChatModel.withUserMessage(chat.id ? chat : { ...chat, id: AssistantTabStorage.newConversationId() }, message, task);
    setChat(baseState);
    const { state } = await runner.runTurn({
      endpoint: host.assistant,
      initialState: baseState,
      message,
      onboarding: Boolean(onboarding),
      signal: controller.signal,
      onState: setChat,
    });
    abort.current = null;
    setWorking(false);
    if (host.conversations && state.id && state.items.length) {
      void keep({ id: state.id, title: AssistantChatPresenter.conversationTitleOf(state), state }).catch(() => undefined);
    }
  }, [chat, host, keep, onboarding, runner, working]);

  const started = useRef(false);
  useEffect(() => {
    if (!starter || started.current || working) return;
    started.current = true;
    void send(starter, AssistantTabStorage.taskTitleOf(onboarding?.from ?? null));
  }, [starter, send, working, onboarding]);

  return {
    contentId, runner, chat, setChat, draft, setDraft, dictating, setDictating,
    working, folded, setFolded, history, setHistory, abort, list, composer, transcribe, send,
  };
}

export function AssistantPanel({ placement, host, onClose, onWorking, starter, onboarding, onExpand, nav }: IAssistantPanelProps): ReactElement {
  const s = useAssistantController({ placement, host, onWorking, starter, onboarding });
  const listShown = !(placement === 'bottom' && s.folded);
  const live = AssistantChatPresenter.liveLine(s.chat, s.working);
  const waiting = placement !== 'studio' && !s.working ? AssistantStageModel.fromItems(s.chat.items).options : null;
  const conversation = (
    <>
      <AssistantHeader placement={placement}
                       cost={s.chat.cost}
                       hasItems={s.chat.items.length > 0}
                       conversations={host.conversations}
                       working={s.working}
                       history={s.history}
                       folded={s.folded}
                       onStartOver={() => {
                         if (s.working) return;
                         s.setChat(EMPTY_CHAT);
                         s.setHistory(false);
                       }}
                       onToggleHistory={() => s.setHistory(!s.history)}
                       onExpand={onExpand}
                       onToggleFold={() => s.setFolded(!s.folded)}
                       onClose={onClose} />
      {onboarding ? <OnboardingLine line={onboarding}
                                    items={s.chat.items}
                                    working={s.working} /> : null}
      {listShown && s.history && host.conversations ? (
        <AssistantHistory current={s.chat.id ?? null}
                          onClose={() => s.setHistory(false)}
                          onOpen={(state) => {
                            s.setChat(state);
                            s.setHistory(false);
                          }} />
      ) : null}
      {listShown && !s.history ? (
        <AssistantMessageList listRef={s.list}
                              chat={s.chat}
                              live={live}
                              waiting={waiting}
                              onExpand={onExpand}
                              onPickSuggestion={(suggestion) => {
                                s.setDraft(suggestion);
                                s.composer.current?.focus();
                              }} />
      ) : null}
      <AssistantComposerForm composerRef={s.composer}
                             draft={s.draft}
                             working={s.working}
                             dictating={s.dictating}
                             transcribe={s.transcribe}
                             onDraft={s.setDraft}
                             onDictating={s.setDictating}
                             onSubmit={() => void s.send(s.draft)}
                             onStop={() => s.abort.current?.abort()} />
    </>
  );

  if (placement === 'studio') {
    return (
      <aside className="assistant assistant--studio"
             data-test-id="assistant-panel"
             data-placement={placement}
             data-working={s.working || undefined}>
        <div className="assistant__chat">
          {nav}
          {conversation}
        </div>
        <AssistantStage chat={s.chat}
                        working={s.working}
                        contentId={s.contentId}
                        onOpen={(doc) => s.runner.openDraft(doc)}
                        onPick={(text) => void s.send(text)} />
      </aside>
    );
  }
  return (
    <aside className={`assistant assistant--${placement}${listShown ? '' : ' assistant--folded'}`}
           data-test-id="assistant-panel"
           data-placement={placement}
           data-working={s.working || undefined}>
      {conversation}
    </aside>
  );
}
