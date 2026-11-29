// Header, scrollable transcript list, and Composer form for AssistantPanel.
import type { ReactElement, ReactNode, RefObject } from 'react';
import { Composer } from '@mosetta/ui';
import type { IComposerHandle } from '@mosetta/ui';
import { AssistantChatPresenter } from './assistantChat';
import type { IChatState } from './assistantChat';
import type { IStageOptions } from './assistantStage';
import { AssistantItem, AssistantSteps } from './assistantMessages';
import type { IOnboardingLine } from './assistantMessages';

/** where the island floats: at the bottom over Home and the lists, over the tree in the editor — or the whole room of its own, beside its stage */
export type TAssistantPlacement = 'bottom' | 'tree' | 'studio';

/** where the panel's parts are played: each a palette's action, at this site's own address (paletteRoles.ts) */
export interface IAssistantHost {
  readonly assistant: string;
  readonly conversations: boolean;
  readonly transcribeAction?: string | null;
}

export interface IAssistantPanelProps {
  readonly placement: TAssistantPlacement;
  readonly host: IAssistantHost;
  readonly onClose: () => void;
  readonly onWorking: (working: boolean) => void;
  readonly starter?: string | null;
  readonly onboarding?: IOnboardingLine | null;
  readonly onExpand?: () => void;
  readonly nav?: ReactNode;
}

const SUGGESTIONS = [
  'What pages does this site have?',
  'Make a new page /about with a heading and a short text about us',
  'Copy the post at https://… into a new blog page',
];

const SendIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 13V3.5M3.8 7.4L8 3.2l4.2 4.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const StopIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <rect x="4.5"
          y="4.5"
          width="7"
          height="7"
          rx="1.2"
          fill="currentColor" />
  </svg>
);

const ExpandIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

export function AssistantHeader({ placement, cost, hasItems, conversations, working, history, folded, onStartOver, onToggleHistory, onExpand, onToggleFold, onClose }: {
  placement: TAssistantPlacement;
  cost: number;
  hasItems: boolean;
  conversations: boolean;
  working: boolean;
  history: boolean;
  folded: boolean;
  onStartOver: () => void;
  onToggleHistory: () => void;
  onExpand?: () => void;
  onToggleFold: () => void;
  onClose: () => void;
}): ReactElement {
  return (
    <div className="assistant__head">
      <span className="assistant__title">Assistant</span>
      {cost > 0 ? <span className="assistant__cost"
                        data-tooltip="What this conversation has cost">${cost.toFixed(3)}</span> : null}
      <button type="button"
              className="assistant__head-button"
              data-test-id="assistant-new"
              disabled={working || !hasItems}
              onClick={onStartOver}>New chat</button>
      {conversations ? (
        <button type="button"
                className="assistant__head-button"
                data-test-id="assistant-history-open"
                aria-pressed={history}
                disabled={working}
                data-tooltip="Your earlier conversations on this site"
                onClick={onToggleHistory}>History</button>
      ) : null}
      {onExpand && placement !== 'studio' ? (
        <button type="button"
                className="assistant__head-button assistant__head-button--icon"
                data-test-id="assistant-expand"
                aria-label="Open the assistant's room"
                data-tooltip="Full screen — the work shows beside the chat"
                onClick={onExpand}>{ExpandIcon}</button>
      ) : null}
      {placement === 'bottom' ? (
        <button type="button"
                className="assistant__head-button"
                data-test-id="assistant-fold"
                aria-label={folded ? 'Show the conversation' : 'Fold to the input'}
                data-tooltip={folded ? 'Show the conversation' : 'Fold to the input'}
                onClick={onToggleFold}>{folded ? '▴' : '▾'}</button>
      ) : null}
      {placement === 'studio' ? null : (
        <button type="button"
                className="assistant__head-button"
                data-test-id="assistant-close"
                aria-label="Close the assistant"
                data-tooltip="Close (⌘J opens it again)"
                onClick={onClose}>✕</button>
      )}
    </div>
  );
}

export function AssistantMessageList({ listRef, chat, live, waiting, onExpand, onPickSuggestion }: {
  listRef: RefObject<HTMLDivElement | null>;
  chat: IChatState;
  live: { readonly text: string; readonly key: string } | null;
  waiting: IStageOptions | null;
  onExpand?: () => void;
  onPickSuggestion: (suggestion: string) => void;
}): ReactElement {
  return (
    <div className="assistant__list"
         ref={listRef}>
      {chat.items.length ? AssistantChatPresenter.segments(chat.items).map((segment) => (segment.kind === 'steps'
        ? <AssistantSteps key={segment.key}
                          tools={segment.tools} />
        : <AssistantItem key={segment.key}
                         item={segment.item} />)) : (
        <div className="assistant__empty">
          <p>Ask for what you want on the site — the assistant builds it in a draft you can see here, and publishes only when you say so.</p>
          {SUGGESTIONS.map((suggestion) => (
            <button key={suggestion}
                    type="button"
                    className="assistant__suggestion"
                    onClick={() => onPickSuggestion(suggestion)}>{suggestion}</button>
          ))}
        </div>
      )}
      {waiting && waiting.picked === null && onExpand ? (
        <div className="assistant__options-call"
             data-test-id="assistant-options-call">
          <span>{waiting.question} — {waiting.items.length} options to look at</span>
          <button type="button"
                  className="assistant__options-open"
                  onClick={onExpand}>See the options</button>
        </div>
      ) : null}
      {live ? (
        <div key={live.key}
             className="assistant__live"
             data-test-id="assistant-live"
             aria-live="polite">
          <span className="assistant__spinner" />
          <span className="assistant__live-text">{live.text}</span>
        </div>
      ) : null}
    </div>
  );
}

export function AssistantComposerForm({ composerRef, draft, working, dictating, transcribe, onDraft, onDictating, onSubmit, onStop }: {
  composerRef: RefObject<IComposerHandle | null>;
  draft: string;
  working: boolean;
  dictating: boolean;
  transcribe: ((audio: Blob) => Promise<string>) | null;
  onDraft: (value: string) => void;
  onDictating: (value: boolean) => void;
  onSubmit: () => void;
  onStop: () => void;
}): ReactElement {
  return (
    <form className="assistant__composer"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}>
      <Composer ref={composerRef}
                size="compact"
                testId="assistant-input"
                value={draft}
                onChange={onDraft}
                placeholder={working ? 'The assistant is working…' : 'What should change on the site?'}
                disabled={working}
                transcribe={transcribe}
                onDictating={onDictating}
                onSubmit={onSubmit}
                labels={{ dictate: transcribe ? 'Dictate in any language — press again when done' : 'Dictate — speak, the words appear here' }}
                actions={working ? (
                  <button type="button"
                          className="assistant__icon assistant__icon--send"
                          data-test-id="assistant-stop"
                          aria-label="Stop"
                          data-tooltip="Stop"
                          onClick={onStop}>{StopIcon}</button>
                ) : (
                  <button type="submit"
                          className="assistant__icon assistant__icon--send"
                          data-test-id="assistant-send"
                          aria-label="Send"
                          disabled={!draft.trim() && !dictating}>{SendIcon}</button>
                )} />
    </form>
  );
}
