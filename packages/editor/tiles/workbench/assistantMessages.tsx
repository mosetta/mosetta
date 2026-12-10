// Message items, tool step runs, conversation history drawer, and onboarding steps bar for the assistant.
import { useEffect, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { Errors } from '@mosetta/core';
import { useServerActionCall } from '@mosetta/react/server-action';
import { EditorUnavailableError } from '../../src/errors';
import { listConversationsToken, readConversationToken } from '../memory/memoryCommon';
import type { IConversationHead } from '../memory/memoryCommon';
import { AssistantChatModel, AssistantChatPresenter } from './assistantChat';
import type { IChatState, TChatItem } from './assistantChat';
import type { TToolItem } from './assistantChatLabels';
import { WorkbenchOnboarding } from './onboarding';

export interface IOnboardingLine {
  /** the site being moved in, if there is one */
  readonly from: string | null;
  /** where the person points their own domain here — the cabinet's settings of this site */
  readonly domainHref: string | null;
  readonly onDismiss: () => void;
}

const MARK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)<>]+)|\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;

function shortLink(href: string): string {
  try {
    const url = new URL(href);
    const shown = `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
    return `${shown.length > 48 ? `${shown.slice(0, 47)}…` : shown}${url.search ? '\u00A0↗' : ''}`;
  } catch {
    // fallback: malformed URL displays verbatim
    return href;
  }
}

function Words({ text }: { text: string }): ReactElement {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(MARK_RE)) {
    if (match.index > at) parts.push(text.slice(at, match.index));
    const [whole, label, labelled, bare, bold, code] = match;
    const key = match.index;
    if (labelled) {
      parts.push(<a key={key}
                    href={labelled}
                    target="_blank"
                    rel="noreferrer">{label}</a>);
    } else if (bare) {
      parts.push(<a key={key}
                    href={bare}
                    target="_blank"
                    rel="noreferrer"
                    title={bare}>{shortLink(bare)}</a>);
    } else if (bold) parts.push(<strong key={key}>{bold}</strong>);
    else if (code) parts.push(<code key={key}>{code}</code>);
    else parts.push(whole);
    at = match.index + whole.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}

const ToolMark: Record<'running' | 'ok' | 'failed', ReactNode> = {
  running: <span className="assistant__spinner"
                 aria-label="working" />,
  ok: <span aria-label="done">✓</span>,
  failed: <span aria-label="failed">!</span>,
};

function Step({ tool }: { tool: TToolItem }): ReactElement {
  return (
    <details className={`assistant__tool assistant__tool--${tool.status}`}
             data-test-id="assistant-tool"
             data-tool={tool.name}
             data-status={tool.status}>
      <summary>
        <span className="assistant__tool-mark">{ToolMark[tool.status]}</span>
        <span className="assistant__tool-summary">{tool.summary}</span>
      </summary>
      {tool.result ? <pre className="assistant__tool-result">{tool.result}</pre> : null}
    </details>
  );
}

export function AssistantSteps({ tools }: { tools: readonly TToolItem[] }): ReactElement {
  const running = tools.some((tool) => tool.status === 'running');
  const failed = tools.filter((tool) => tool.status === 'failed').length;
  const pictures = tools.flatMap((tool) => tool.pictures ?? []);
  const status = running ? 'running' : failed ? 'failed' : 'ok';
  return (
    <>
      <details className={`assistant__steps-run assistant__steps-run--${status}`}
               data-test-id="assistant-steps"
               data-status={status}>
        <summary>
          <span className="assistant__tool-mark">{ToolMark[status]}</span>
          <span className="assistant__tool-summary">
            {AssistantChatPresenter.stepsSummary(tools)}
            {failed ? <span className="assistant__steps-failed">{`\u00A0· ${failed} failed`}</span> : null}
          </span>
        </summary>
        <div className="assistant__steps-list">
          {tools.map((tool) => <Step key={tool.id}
                                     tool={tool} />)}
        </div>
      </details>
      {pictures.length ? (
        <div className="assistant__pictures"
             data-test-id="assistant-pictures">
          {pictures.map((picture) => (
            <a key={picture.url}
               href={picture.url}
               target="_blank"
               rel="noreferrer"
               data-tooltip={picture.caption}>
              <img src={picture.url}
                   alt={picture.caption}
                   loading="lazy" />
            </a>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function AssistantItem({ item }: { item: Exclude<TChatItem, TToolItem> }): ReactElement | null {
  switch (item.kind) {
    case 'user':
      return item.task ? (
        <details className="assistant__task"
                 data-test-id="assistant-task">
          <summary>
            <span className="assistant__task-title">{item.task}</span>
            <span className="assistant__task-open">your answers</span>
          </summary>
          <div className="assistant__task-text">{item.text}</div>
        </details>
      ) : <div className="assistant__user"
               data-test-id="assistant-user">{item.text}</div>;
    case 'assistant':
      return <div className="assistant__reply"
                  data-test-id="assistant-reply"><Words text={item.text} /></div>;
    case 'error':
      return <div className="assistant__error"
                  data-test-id="assistant-error">{item.text}</div>;
    default:
      return Errors.assertNever(item);
  }
}

export function AssistantHistory({ current, onOpen, onClose }: {
  current: string | null; onOpen: (state: IChatState) => void; onClose: () => void;
}): ReactElement {
  const list = useServerActionCall(listConversationsToken);
  const read = useServerActionCall(readConversationToken);
  const [heads, setHeads] = useState<readonly IConversationHead[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    list({}).then(
      (answer) => alive && setHeads(answer.conversations),
      (error: unknown) => alive && setFailure(Errors.toError(error).message || 'the site could not be reached'),
    );
    return () => {
      alive = false;
    };
  }, [list]);
  const open = async (id: string): Promise<void> => {
    setOpening(id);
    setFailure(null);
    try {
      const state = AssistantChatModel.fromKept((await read({ id })).conversation);
      if (!state) throw new EditorUnavailableError('that conversation is gone');
      onOpen(state);
    } catch (error) {
      setFailure(Errors.toError(error).message);
    } finally {
      setOpening(null);
    }
  };
  return (
    <div className="assistant__history"
         data-test-id="assistant-history">
      <div className="assistant__history-head">
        <span>Your conversations on this site</span>
        <button type="button"
                className="assistant__head-button"
                onClick={onClose}>Back</button>
      </div>
      {failure ? <div className="assistant__error">{failure}</div> : null}
      {heads === null && !failure ? <div className="assistant__thinking">Reading them…</div> : null}
      {heads?.length === 0 ? <p className="assistant__history-empty">Nothing kept yet: a conversation is kept here after its first answer.</p> : null}
      {heads?.map((head) => (
        <button key={head.id}
                type="button"
                className={`assistant__history-item${head.id === current ? ' assistant__history-item--current' : ''}`}
                data-test-id="assistant-history-item"
                disabled={opening !== null}
                onClick={() => void open(head.id)}>
          <span className="assistant__history-title">{head.title}</span>
          <span className="assistant__history-when">
            {opening === head.id ? 'Opening…' : new Date(head.updatedAt).toLocaleString('en', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
          </span>
        </button>
      ))}
    </div>
  );
}

export function OnboardingLine({ line, items, working }: { line: IOnboardingLine; items: readonly TChatItem[]; working: boolean }): ReactElement {
  const steps = WorkbenchOnboarding.steps(items, working, line.from);
  const yours = steps[steps.length - 1].state === 'active';
  const picking = !working && steps.some((step) => step.id === 'choose' && step.state === 'active') && WorkbenchOnboarding.waitingForPick(items);
  const stopped = steps.some((step) => step.state === 'stopped');
  return (
    <div className="assistant__onboarding"
         data-test-id="assistant-onboarding">
      <ol className="assistant__steps">
        {steps.map((step) => (
          <li key={step.id}
              className={`assistant__step assistant__step--${step.state}`}
              data-step={step.id}
              data-state={step.state}>{step.label}</li>
        ))}
      </ol>
      {stopped ? <p className="assistant__onboarding-next">The assistant stopped before it finished. Ask it to go on, or say what to do next.</p> : null}
      {picking ? <p className="assistant__onboarding-next">Pick one of the options — the site is built from the one you take. Say here if none of them is right.</p> : null}
      {yours ? (
        <p className="assistant__onboarding-next">
          Open the draft in Pages and look it over, ask here for changes, publish when it is right.
          {line.domainHref ? (
            <>
              {' '}
              <a href={line.domainHref}
                 target="_blank"
                 rel="noreferrer">Point your domain here</a>
              {' '}
              when you are ready.
            </>
          ) : null}
        </p>
      ) : null}
      <button type="button"
              className="assistant__onboarding-close"
              data-test-id="assistant-onboarding-close"
              aria-label="Put the steps away"
              data-tooltip="Put the steps away"
              onClick={line.onDismiss}>✕</button>
    </div>
  );
}
