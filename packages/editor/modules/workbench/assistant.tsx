// The ASSISTANT panel beside the workbench: the person writes what they want, the platform's
// assistant does it with the editor's own content tools — as this person, on this site — and the
// workbench follows: a draft it changes is read again into every canvas holding it (unless the
// person has unsaved work there), a draft it opens or makes is opened, the lists are read anew.
// While it works the workbench is frozen: edits made under it would only collide with its own.
import { useComponent, useDi } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { editingSessionHubOf, ensureEditingSession } from '@mosetta/content';
import type { EditingSession, ILoadedDraft, IPageDoc } from '@mosetta/content';
import { fullServerModuleId } from '@mosetta/server-action/core';
import { ensureServerActionClient, SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { useDiOptional, useRoute } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { WORKSPACE_TOKEN } from './workspace';
import { basePathOf, pathOfView } from './workbenchAddress';
import type { IOpenDoc } from './workbenchAddress';
import {
  ASSISTANT_PATH,
  changesContent,
  chatEvents,
  chatReduce,
  draftTouched,
  EMPTY_CHAT,
  IChatState,
  IDraftTouched,
  TChatItem,
  withUserMessage,
} from './assistantChat';
import './assistant.css';

/** the conversation, kept for this tab of this site — a reload keeps it, another tab starts its own */
const storageKey = (): string => `mosetta-assistant:${window.location.host}`;

function readChat(): IChatState {
  try {
    const raw = window.sessionStorage.getItem(storageKey());
    const held = raw ? (JSON.parse(raw) as Partial<IChatState>) : null;
    if (held && Array.isArray(held.items) && Array.isArray(held.history)) return { items: held.items, history: held.history, cost: Number(held.cost) || 0 };
  } catch { /* storage denied, or not ours */ }
  return EMPTY_CHAT;
}

function writeChat(state: IChatState): void {
  try {
    window.sessionStorage.setItem(storageKey(), JSON.stringify(state));
  } catch {
    // too large for the tab's storage, or denied: the conversation lives for the page only
  }
}

// the little of markdown a model writes in a chat: [words](link), a bare link, **bold**, `code`
const MARK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)<>]+)|\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;

/** a link as words: the host and the path, cut short — a signed preview link is long */
function shortLink(href: string): string {
  try {
    const url = new URL(href);
    const shown = `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
    return `${shown.length > 48 ? `${shown.slice(0, 47)}…` : shown}${url.search ? ' ↗' : ''}`;
  } catch {
    return href;
  }
}

/** the assistant's words: paragraphs as written, links short, a little markdown understood */
function Words({ text }: { text: string }) {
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

function Item({ item }: { item: TChatItem }) {
  switch (item.kind) {
    case 'user':
      return <div className="assistant__user"
                  data-test-id="assistant-user">{item.text}</div>;
    case 'assistant':
      return <div className="assistant__reply"
                  data-test-id="assistant-reply"><Words text={item.text} /></div>;
    case 'tool':
      return (
        <details className={`assistant__tool assistant__tool--${item.status}`}
                 data-test-id="assistant-tool"
                 data-tool={item.name}
                 data-status={item.status}>
          <summary>
            <span className="assistant__tool-mark">{ToolMark[item.status]}</span>
            <span className="assistant__tool-summary">{item.summary}</span>
          </summary>
          {item.result ? <pre className="assistant__tool-result">{item.result}</pre> : null}
        </details>
      );
    case 'error':
      return <div className="assistant__error"
                  data-test-id="assistant-error">{item.text}</div>;
    default:
      return null;
  }
}

const SUGGESTIONS = [
  'What pages does this site have?',
  'Make a new page /about with a heading and a short text about us',
  'Copy the post at https://… into a new blog page',
];

export interface IAssistantPanelProps {
  readonly onClose: () => void;
  /** the workbench freezes while the assistant works */
  readonly onWorking: (working: boolean) => void;
}

export function AssistantPanel({ onClose, onWorking }: IAssistantPanelProps) {
  const di = useDi(DI_CONTAINER_TOKEN);
  const workspace = useDiOptional(WORKSPACE_TOKEN);
  const router = useDiOptional(ROUTER_TOKEN);
  const route = useRoute();
  // the content module of THIS editor — where a changed draft is read again
  const reference = useComponent().reference;
  const contentId = fullServerModuleId({ namespace: reference.namespace, version: reference.version, name: 'content' });
  const [chat, setChat] = useState<IChatState>(readChat);
  const [draft, setDraft] = useState('');
  const [working, setWorking] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => writeChat(chat), [chat]);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [chat.items]);
  useEffect(() => onWorking(working), [working, onWorking]);

  /** a draft the assistant changed, read again into every canvas that holds it unchanged */
  const reload = useCallback(async (touched: IDraftTouched): Promise<void> => {
    // the canvases are the workspace's tabs, each with its own session in the hub
    const hub = editingSessionHubOf(di);
    const tabs = workspace?.snapshot().tabs ?? [];
    const sessions: EditingSession[] = hub
      ? tabs.map((tab) => hub.peek(tab.id)).filter((session): session is EditingSession => session !== null)
      : [ensureEditingSession(di)];
    const holding = sessions.filter((session) => {
      const state = session.snapshot();
      return state.kind === touched.kind && state.pageName === touched.name && state.draftId === touched.draftId && !state.dirty;
    });
    if (!holding.length) return;
    const res = await fetch(`/api/server-action/${contentId}/loadPageDraft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ name: touched.name, draftId: touched.draftId, kind: touched.kind }),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; draft?: ILoadedDraft<IPageDoc> } | null;
    if (!body?.ok || !body.draft) return;
    for (const session of holding) session.openPage(touched.name, touched.draftId, body.draft.doc, touched.kind);
  }, [contentId, di, workspace]);

  /**
   * A draft the assistant made, opened: as a tab where the editor is up, else by a move to the
   * editor's page (Home and the lists have no tabs) — the way the pages list opens one
   */
  const openDraft = useCallback((doc: IOpenDoc): void => {
    if (workspace) {
      workspace.open(doc);
      return;
    }
    if (!route || !router?.active) return;
    const { pathname, version } = pathOfView(basePathOf(route.pattern ?? null, route.path ?? '/'), { view: 'editor', ...doc });
    const query = new URLSearchParams(version).toString();
    void router.navigate(query ? `${pathname}?${query}` : pathname);
  }, [route, router, workspace]);

  const send = useCallback(async (text: string): Promise<void> => {
    const message = text.trim();
    if (!message || working) return;
    setDraft('');
    setWorking(true);
    const controller = new AbortController();
    abort.current = controller;
    let state = withUserMessage(chat, message);
    setChat(state);
    const calls = new Map<string, { name: string; args: unknown }>();
    let changed = false;
    try {
      const res = await fetch(ASSISTANT_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ history: chat.history, input: { text: message, context: { path: `${window.location.pathname}${window.location.search}` } } }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const failure = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        state = chatReduce(state, { type: 'error', message: failure?.error?.message ?? `the assistant answered ${res.status}` });
        setChat(state);
        return;
      }
      for await (const event of chatEvents(res.body)) {
        state = chatReduce(state, event);
        setChat(state);
        if (event.type === 'tool') calls.set(event.id, { name: event.name, args: event.args });
        if (event.type === 'tool_result' && event.ok && changesContent(event.name)) {
          changed = true;
          const call = calls.get(event.id);
          const touched = call ? draftTouched(call.name, call.args, event.text) : null;
          if (touched?.fresh) openDraft({ kind: touched.kind, page: touched.name, draftId: touched.draftId });
          else if (touched) void reload(touched);
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        state = chatReduce(state, { type: 'error', message: `the conversation broke off: ${(e as Error).message}` });
        setChat(state);
      }
    } finally {
      abort.current = null;
      setWorking(false);
      // the lists and the pages panel read the site anew
      if (changed) {
        ensureServerActionClient(di);
        di.getByToken(SERVER_DATA_MANAGER).invalidate(['pages']);
      }
    }
  }, [chat, di, openDraft, reload, working]);

  const startOver = (): void => {
    if (working) return;
    setChat(EMPTY_CHAT);
  };

  return (
    <aside className="assistant"
           data-test-id="assistant-panel"
           data-working={working || undefined}>
      <div className="assistant__head">
        <span className="assistant__title">Assistant</span>
        {chat.cost > 0 ? <span className="assistant__cost"
                               data-tooltip="What this conversation has cost">${chat.cost.toFixed(3)}</span> : null}
        <button type="button"
                className="assistant__head-button"
                data-test-id="assistant-new"
                disabled={working || !chat.items.length}
                onClick={startOver}>New chat</button>
        <button type="button"
                className="assistant__head-button"
                data-test-id="assistant-close"
                aria-label="Close the assistant"
                onClick={onClose}>✕</button>
      </div>
      <div className="assistant__list"
           ref={list}>
        {chat.items.length ? chat.items.map((item, i) => <Item key={i}
                                                               item={item} />) : (
          <div className="assistant__empty">
            <p>Ask for what you want on the site — the assistant builds it in a draft you can see here, and publishes only when you say so.</p>
            {SUGGESTIONS.map((suggestion) => (
              <button key={suggestion}
                      type="button"
                      className="assistant__suggestion"
                      onClick={() => setDraft(suggestion)}>{suggestion}</button>
            ))}
          </div>
        )}
        {working && chat.items[chat.items.length - 1]?.kind === 'user' ? <div className="assistant__thinking">Thinking…</div> : null}
      </div>
      <form className="assistant__composer"
            onSubmit={(e) => {
              e.preventDefault();
              void send(draft);
            }}>
        <textarea className="assistant__input"
                  data-test-id="assistant-input"
                  value={draft}
                  placeholder={working ? 'The assistant is working…' : 'What should change on the site?'}
                  disabled={working}
                  rows={3}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void send(draft);
                    }
                  }} />
        {working ? (
          <button type="button"
                  className="assistant__send"
                  data-test-id="assistant-stop"
                  onClick={() => abort.current?.abort()}>Stop</button>
        ) : (
          <button type="submit"
                  className="assistant__send"
                  data-test-id="assistant-send"
                  disabled={!draft.trim()}>Send</button>
        )}
      </form>
    </aside>
  );
}
