// Header with Feed/Playground switch, scrollable transcript with inline pinned cards, and Composer form.
import { Fragment } from 'react';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { Composer } from '@mosetta/ui';
import type { IComposerHandle } from '@mosetta/ui';
import { AssistantChatPresenter } from './assistantChat';
import type { IChatState } from './assistantChat';
import { AssistantFeedModel } from './assistantFeedModel';
import type { TAssistantMode } from './assistantFeedModel';
import { AssistantFeedStepCards } from './assistantFeedCards';
import { AssistantItem, AssistantSteps } from './assistantMessages';
import type { IOnboardingLine } from './assistantMessages';
import type { IOpenDoc } from './workbenchAddress';

/** where the panel's parts are played: each a palette's action, at this site's own address (paletteRoles.ts) */
export interface IAssistantHost {
  readonly assistant: string;
  readonly conversations: boolean;
  readonly transcribeAction?: string | null;
}

export interface IAssistantPanelProps {
  readonly host: IAssistantHost;
  readonly starter?: string | null;
  readonly onboarding?: IOnboardingLine | null;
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

export function AssistantHeader({ mode, cost, hasItems, conversations, working, history, onModeChange, onStartOver, onToggleHistory }: {
  readonly mode: TAssistantMode;
  readonly cost: number;
  readonly hasItems: boolean;
  readonly conversations: boolean;
  readonly working: boolean;
  readonly history: boolean;
  readonly onModeChange: (mode: TAssistantMode) => void;
  readonly onStartOver: () => void;
  readonly onToggleHistory: () => void;
}): ReactElement {
  return (
    <div className="assistant__head">
      <span className="assistant__title">Assistant</span>
      <div className="assistant__mode-switch"
           role="group"
           aria-label="Assistant view mode"
           data-test-id="assistant-mode-switch">
        <button type="button"
                className={`assistant__mode-btn${mode === 'feed' ? ' assistant__mode-btn--on' : ''}`}
                data-test-id="assistant-mode-feed"
                aria-pressed={mode === 'feed'}
                onClick={() => onModeChange('feed')}>Feed</button>
        <button type="button"
                className={`assistant__mode-btn${mode === 'playground' ? ' assistant__mode-btn--on' : ''}`}
                data-test-id="assistant-mode-playground"
                aria-pressed={mode === 'playground'}
                onClick={() => onModeChange('playground')}>Playground</button>
      </div>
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
    </div>
  );
}

export function AssistantMessageList({ listRef, mode, chat, working, contentId, live, onOpenDoc, onPickOption, onRetry, onPickSuggestion }: {
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly mode: TAssistantMode;
  readonly chat: IChatState;
  readonly working: boolean;
  readonly contentId: string;
  readonly live: { readonly text: string; readonly key: string } | null;
  readonly onOpenDoc: (doc: IOpenDoc) => void;
  readonly onPickOption: (text: string) => void;
  readonly onRetry: () => void;
  readonly onPickSuggestion: (suggestion: string) => void;
}): ReactElement {
  const canRetry = !working && AssistantFeedModel.lastUserPrompt(chat) !== null;
  return (
    <div className="assistant__list"
         ref={listRef}>
      {chat.items.length ? AssistantChatPresenter.segments(chat.items).map((segment) => {
        if (segment.kind === 'steps') {
          const card = mode === 'feed' ? AssistantFeedModel.cardOfSegment(segment.tools, chat.items, segment.key) : null;
          return (
            <Fragment key={segment.key}>
              <AssistantSteps tools={segment.tools} />
              {card ? (
                <AssistantFeedStepCards card={card}
                                        contentId={contentId}
                                        working={working}
                                        onOpen={onOpenDoc}
                                        onPick={onPickOption} />
              ) : null}
            </Fragment>
          );
        }
        if (segment.item.kind === 'error') {
          return (
            <div key={segment.key}
                 className="assistant__error-row">
              <AssistantItem item={segment.item} />
              {canRetry ? (
                <button type="button"
                        className="assistant__retry"
                        data-test-id="assistant-retry"
                        onClick={onRetry}>Retry</button>
              ) : null}
            </div>
          );
        }
        return <AssistantItem key={segment.key}
                              item={segment.item} />;
      }) : (
        <div className="assistant__empty">
          <p>Ask for what you want on the site — the assistant builds drafts with inline previews you can inspect here and open in the editor whenever you are ready.</p>
          {SUGGESTIONS.map((suggestion) => (
            <button key={suggestion}
                    type="button"
                    className="assistant__suggestion"
                    onClick={() => onPickSuggestion(suggestion)}>{suggestion}</button>
          ))}
        </div>
      )}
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
  readonly composerRef: RefObject<IComposerHandle | null>;
  readonly draft: string;
  readonly working: boolean;
  readonly dictating: boolean;
  readonly transcribe: ((audio: Blob) => Promise<string>) | null;
  readonly onDraft: (value: string) => void;
  readonly onDictating: (value: boolean) => void;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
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
