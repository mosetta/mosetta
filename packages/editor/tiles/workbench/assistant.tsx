// The ASSISTANT of the workbench: an island over it where the person says what they want, and
// the platform's assistant does it with the editor's own content tools — as this person, on this
// site. Where it floats depends on the page: at the bottom over Home and the lists, over the tree
// in the editor — never a column taking the room. The workbench follows it: a block it is about to
// change is selected in the canvas, a draft it changed is read again into every canvas holding it
// (unless the person has unsaved work there) with the block it touched selected, a draft it opens,
// makes or changes elsewhere is opened, the lists are read anew. While it works the workbench is
// frozen: edits made under it would only collide with its own. What the person sees — the page,
// the draft, the block selected — goes with every message.
import { useComponent, useDi } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { editingSessionHubOf, ensureEditingSession } from '@mosetta/content';
import type { ContentKind, EditingSession, ILoadedDraft, IPageDoc } from '@mosetta/content';
import { fullServerTileId } from '@mosetta/server-action/core';
import { ensureServerActionClient, SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { useDiOptional, useRoute } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { WORKSPACE_TOKEN } from './workspace';
import { basePathOf, pathOfView } from './workbenchAddress';
import type { IOpenDoc } from './workbenchAddress';
import {
  changesContent,
  chatEvents,
  chatReduce,
  chatSegments,
  draftTouched,
  EMPTY_CHAT,
  IChatState,
  IDraftTouched,
  liveLine,
  nodeOfCall,
  stepsSummary,
  TChatItem,
  touchedNodes,
  withUserMessage,
  chatOfKept,
  conversationTitleOf,
} from './assistantChat';
import { useDictation } from './dictation';
import { onboardingSteps, waitingForPick } from './onboarding';
import { AssistantStage } from './assistantStageView';
import { stageOf } from './assistantStage';
import './assistant.css';

/** a conversation written down where the host keeps them — after every turn; a failure keeps it in the tab only */
async function keepConversation(path: string, state: IChatState): Promise<void> {
  if (!state.id || !state.items.length) return;
  try {
    const res = await fetch(`${path}/${encodeURIComponent(state.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ title: conversationTitleOf(state), state }),
    });
    await res.body?.cancel();
  } catch { /* the platform unreachable: the tab keeps it */ }
}

const newConversationId = (): string => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

interface IKeptHead {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
}

/** the person's conversations on this site, the newest first — one opened takes the panel's place */
function History({ path, current, onOpen, onClose }: { path: string; current: string | null; onOpen: (state: IChatState) => void; onClose: () => void }) {
  const [heads, setHeads] = useState<IKeptHead[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(path, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as { conversations?: IKeptHead[]; error?: { message?: string } } | null;
        if (!alive) return;
        if (res.ok && Array.isArray(body?.conversations)) setHeads(body.conversations);
        else setFailure(body?.error?.message ?? `the platform answered ${res.status}`);
      })
      .catch(() => alive && setFailure('the platform could not be reached'));
    return () => {
      alive = false;
    };
  }, [path]);
  const open = async (id: string) => {
    setOpening(id);
    setFailure(null);
    try {
      const res = await fetch(`${path}/${encodeURIComponent(id)}`, { headers: { accept: 'application/json' } });
      const body = (await res.json().catch(() => null)) as { conversation?: unknown; error?: { message?: string } } | null;
      const state = chatOfKept(body?.conversation);
      if (!res.ok || !state) throw new Error(body?.error?.message ?? `the platform answered ${res.status}`);
      onOpen(state);
    } catch (e) {
      setFailure((e as Error).message);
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
          <span className="assistant__history-when">{opening === head.id ? 'Opening…' : new Date(head.updatedAt).toLocaleString('en', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
        </button>
      ))}
    </div>
  );
}

/** the conversation, kept for this tab of this site — a reload keeps it, another tab starts its own */
const storageKey = (): string => `mosetta-assistant:${window.location.host}`;

function readChat(): IChatState {
  try {
    const raw = window.sessionStorage.getItem(storageKey());
    const held = raw ? (JSON.parse(raw) as Partial<IChatState>) : null;
    if (held && Array.isArray(held.items) && Array.isArray(held.history)) return { items: held.items, history: held.history, cost: Number(held.cost) || 0, ...(typeof held.id === 'string' ? { id: held.id } : {}) };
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

type TToolItem = Extract<TChatItem, { kind: 'tool' }>;

/** one step as it went, opened from its run: what it acted on and what it answered */
function Step({ tool }: { tool: TToolItem }) {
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

/**
 * A run of steps between the words, as one line: what they came to, counted by kind; opened, each
 * step as it went. What the assistant looked at — its screenshots — stays in sight under it.
 */
function Steps({ tools }: { tools: readonly TToolItem[] }) {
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
            {stepsSummary(tools)}
            {failed ? <span className="assistant__steps-failed">{` · ${failed} failed`}</span> : null}
          </span>
        </summary>
        <div className="assistant__steps-list">
          {tools.map((tool) => <Step key={tool.id}
                                     tool={tool} />)}
        </div>
      </details>
      {/* what the assistant looked at, as it saw it */}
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

function Item({ item }: { item: Exclude<TChatItem, TToolItem> }) {
  switch (item.kind) {
    case 'user':
      // a task the workbench wrote for the person: theirs to open, the model's to read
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
      return null;
  }
}

const SUGGESTIONS = [
  'What pages does this site have?',
  'Make a new page /about with a heading and a short text about us',
  'Copy the post at https://… into a new blog page',
];

const MicIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <rect x="5.5"
          y="1.8"
          width="5"
          height="8.4"
          rx="2.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4" />
    <path d="M3.2 7.6a4.8 4.8 0 0 0 9.6 0M8 12.4v2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round" />
  </svg>
);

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

/** where the island floats: at the bottom over Home and the lists, over the tree in the editor — or the whole room of its own, beside its stage */
export type TAssistantPlacement = 'bottom' | 'tree' | 'studio';

/** where the host answers for what the panel uses (its declared capabilities) */
export interface IAssistantHost {
  /** the assistant itself */
  readonly assistant: string;
  /** where the person's conversations are kept; null — kept in the tab only, no history */
  readonly conversations: string | null;
  /** where dictation is written out (any language, no switch); null — the browser recognizes it */
  readonly transcribe: string | null;
}

export interface IAssistantPanelProps {
  readonly placement: TAssistantPlacement;
  readonly host: IAssistantHost;
  readonly onClose: () => void;
  /** the workbench freezes while the assistant works */
  readonly onWorking: (working: boolean) => void;
  /** a first message sent as soon as the panel is up — a site just made to move another one in */
  readonly starter?: string | null;
  /** moving a site in: the steps line over the conversation, and the way on once it is built */
  readonly onboarding?: IOnboardingLine | null;
  /** the island into the assistant's own room; absent — no way there */
  readonly onExpand?: () => void;
  /** the room's way around, over the conversation — the room draws no sidebar */
  readonly nav?: ReactNode;
}

export interface IOnboardingLine {
  /** the site being moved in, if there is one */
  readonly from: string | null;
  /** the model the platform builds it with — the platform's choice, never shown or picked */
  readonly model: string | null;
  /** where the person points their own domain here — the cabinet's settings of this site */
  readonly domainHref: string | null;
  readonly onDismiss: () => void;
}

const INPUT_HEIGHT_MAX = 168;

// how long a draft the assistant changed is waited for to reach a canvas just opened for it
const HELD_WAIT_MS = 5000;
const HELD_POLL_MS = 150;

/** what a task the workbench wrote for the person is called in the conversation */
function taskTitleOf(from: string | null): string {
  if (!from) return 'Building your site from your answers';
  try {
    return `Moving ${new URL(from).host.replace(/^www\./, '')} in`;
  } catch {
    return `Moving ${from} in`;
  }
}

/** a recording's length as a clock: 0:07, 1:42 */
const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** moving a site in: where the assistant is, and the person's turn once the home page is built */
function OnboardingLine({ line, items, working }: { line: IOnboardingLine; items: readonly TChatItem[]; working: boolean }) {
  const steps = onboardingSteps(items, working, line.from);
  const yours = steps[steps.length - 1].state === 'active';
  const picking = !working && steps.some((step) => step.id === 'choose' && step.state === 'active') && waitingForPick(items);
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
      {stopped ? (
        <p className="assistant__onboarding-next">The assistant stopped before it finished. Ask it to go on, or say what to do next.</p>
      ) : null}
      {picking ? (
        <p className="assistant__onboarding-next">Pick one of the options — the site is built from the one you take. Say here if none of them is right.</p>
      ) : null}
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

export function AssistantPanel({ placement, host, onClose, onWorking, starter, onboarding, onExpand, nav }: IAssistantPanelProps) {
  // where the panel is NOW — a turn outlives the render it began in, and the room shows drafts on its stage
  const placed = useRef(placement);
  placed.current = placement;
  const di = useDi(DI_CONTAINER_TOKEN);
  const workspace = useDiOptional(WORKSPACE_TOKEN);
  const router = useDiOptional(ROUTER_TOKEN);
  const route = useRoute();
  // the content module of THIS editor — where a changed draft is read again
  const reference = useComponent().reference;
  const contentId = fullServerTileId({ namespace: reference.namespace, version: reference.version, name: 'content' });
  const [chat, setChat] = useState<IChatState>(readChat);
  const [draft, setDraft] = useState('');
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [working, setWorking] = useState(false);
  // over Home and the lists the island folds to its input when the person wants the page back
  const [folded, setFolded] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const dictation = useDictation(setDraft, () => draftRef.current, host.transcribe);
  useEffect(() => writeChat(chat), [chat]);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [chat.items, chat.live, folded]);
  useEffect(() => onWorking(working), [working, onWorking]);
  // the field grows with what is written, up to a few lines — never dragged
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, INPUT_HEIGHT_MAX)}px`;
  }, [draft]);

  /** the canvases holding a draft: the workspace's tabs, each with its own session in the hub */
  // the workbench as it is NOW — a turn outlives the render it began in: begun on Home (no tabs, no
  // workspace), it goes on in the editor the turn itself opened, and must find the canvases there
  const now = useRef({ workspace, route, router });
  now.current = { workspace, route, router };
  const sessionsOn = useCallback((kind: ContentKind, name: string, draftId: string): EditingSession[] => {
    const hub = editingSessionHubOf(di);
    const tabs = now.current.workspace?.snapshot().tabs ?? [];
    const sessions: EditingSession[] = hub
      ? tabs.map((tab) => hub.peek(tab.id)).filter((session): session is EditingSession => session !== null)
      : [ensureEditingSession(di)];
    return sessions.filter((session) => {
      const state = session.snapshot();
      return state.kind === kind && state.pageName === name && state.draftId === draftId;
    });
  }, [di]);

  /** a draft the assistant changed, read again into every canvas that holds it unchanged — false: none does */
  const reload = useCallback(async (touched: IDraftTouched, select: string | null): Promise<boolean> => {
    const holding = sessionsOn(touched.kind, touched.name, touched.draftId);
    if (!holding.length) return false;
    const clean = holding.filter((session) => !session.snapshot().dirty);
    if (!clean.length) return true;
    const res = await fetch(`/api/server-action/${contentId}/loadPageDraft`, {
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
  }, [contentId, sessionsOn]);

  /**
   * A draft opened in front of the person: as a tab where the editor is up, else by a move to the
   * editor's page (Home and the lists have no tabs) — the way the pages list opens one
   */
  const openDraft = useCallback((doc: IOpenDoc): void => {
    const { workspace: tabs, route: at, router: moves } = now.current;
    if (tabs) {
      tabs.open(doc);
      return;
    }
    if (!at || !moves?.active) return;
    const { pathname, version } = pathOfView(basePathOf(at.pattern ?? null, at.path ?? '/'), { view: 'editor', ...doc });
    const query = new URLSearchParams(version).toString();
    void moves.navigate(query ? `${pathname}?${query}` : pathname);
  }, []);

  /** the block a tool is about to look at or change, selected where its draft is open */
  const aboutToTouch = (name: string, args: unknown): void => {
    const node = nodeOfCall(name, args);
    const a = args as { name?: unknown; draftId?: unknown; kind?: unknown };
    if (!node || typeof a.name !== 'string' || typeof a.draftId !== 'string') return;
    for (const session of sessionsOn(a.kind === 'prefabs' ? 'prefabs' : 'pages', a.name, a.draftId)) session.selectNode(node);
  };

  /**
   * A draft a tool changed, in front of the person: opened when new, read again where open, opened
   * where not. A canvas still on its way to the draft (opened a moment ago, for a draft the assistant
   * has just made) reads it as it is when it gets there — maybe before this change was saved — so it
   * is read again once a canvas holds it.
   */
  const follow = async (touched: IDraftTouched | null, result: string): Promise<void> => {
    // in the assistant's room the stage shows the draft — nothing opens over it
    if (!touched || placed.current === 'studio') return;
    const doc = { kind: touched.kind, page: touched.name, draftId: touched.draftId };
    if (touched.fresh) {
      openDraft(doc);
      return;
    }
    const select = touchedNodes(result)[0] ?? null;
    if (await reload(touched, select)) return;
    openDraft(doc);
    void (async () => {
      for (let waited = 0; waited < HELD_WAIT_MS; waited += HELD_POLL_MS) {
        await new Promise((resolve) => setTimeout(resolve, HELD_POLL_MS));
        if (sessionsOn(touched.kind, touched.name, touched.draftId).length) {
          await reload(touched, select);
          return;
        }
      }
    })();
  };

  /** what the person looks at — the page and the block selected in the canvas in front */
  const contextNow = (): Record<string, unknown> => {
    const active = editingSessionHubOf(di)?.active.snapshot();
    return {
      path: `${window.location.pathname}${window.location.search}`,
      ...(active?.pageName ? {
        selection: {
          kind: active.kind,
          page: active.pageName,
          ...(active.draftId ? { draftId: active.draftId } : {}),
          ...(active.selectedNodeId ? { node: active.selectedNodeId } : {}),
        },
      } : {}),
    };
  };

  const send = useCallback(async (typed: string, task?: string): Promise<void> => {
    if (working) return;
    // sent while dictating: what is being said goes with it
    const message = (!task && (dictation.listening || dictation.busy) ? await dictation.finish() : typed).trim();
    if (!message) return;
    if (!task) setDraft('');
    setFolded(false);
    setWorking(true);
    const controller = new AbortController();
    abort.current = controller;
    // a conversation's first message names it where the platform keeps it
    let state = withUserMessage(chat.id ? chat : { ...chat, id: newConversationId() }, message, task);
    setChat(state);
    const calls = new Map<string, { name: string; args: unknown }>();
    let changed = false;
    try {
      const res = await fetch(host.assistant, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        // while a site is being moved in, its turns ask to count against what moving it may spend —
        // the platform decides (the build's model, more steps) by the site's own record
        // the platform picks the model: it starts small and hands a hard task to a stronger one
        body: JSON.stringify({ history: chat.history, input: { text: message, context: contextNow(), ...(onboarding ? { onboarding: true } : {}) } }),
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
        if (event.type === 'tool') {
          calls.set(event.id, { name: event.name, args: event.args });
          aboutToTouch(event.name, event.args);
        }
        if (event.type === 'tool_result' && event.ok && changesContent(event.name)) {
          changed = true;
          const call = calls.get(event.id);
          await follow(call ? draftTouched(call.name, call.args, event.text) : null, event.text);
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        state = chatReduce(state, { type: 'error', message: `the conversation broke off: ${(e as Error).message}` });
        setChat(state);
      }
    } finally {
      abort.current = null;
      // whatever it was busy with is over
      if (state.live) {
        state = { ...state, live: null };
        setChat(state);
      }
      setWorking(false);
      // written down where the host keeps them: a closed tab loses nothing
      if (host.conversations) void keepConversation(host.conversations, state);
      // the lists and the pages panel read the site anew
      if (changed) {
        ensureServerActionClient(di);
        di.getByToken(SERVER_DATA_MANAGER).invalidate(['pages']);
      }
    }
  }, [chat, di, dictation, host, onboarding, openDraft, reload, sessionsOn, working]);

  // the first message of a site moved in: sent once, as if the person had written it
  const started = useRef(false);
  useEffect(() => {
    if (!starter || started.current || working) return;
    started.current = true;
    void send(starter, taskTitleOf(onboarding?.from ?? null));
  }, [starter, send, working, onboarding]);

  // the person's earlier conversations, shown in the list's place
  const [history, setHistory] = useState(false);
  const startOver = (): void => {
    if (working) return;
    setChat(EMPTY_CHAT);
    setHistory(false);
  };

  const listShown = !(placement === 'bottom' && folded);
  const live = liveLine(chat, working);
  // options waiting for a pick: they are seen on the room's stage — the island leads there
  const waiting = placement !== 'studio' && !working ? stageOf(chat.items).options : null;
  const conversation = (
    <>
      <div className="assistant__head">
        <span className="assistant__title">Assistant</span>
        {chat.cost > 0 ? <span className="assistant__cost"
                               data-tooltip="What this conversation has cost">${chat.cost.toFixed(3)}</span> : null}
        <button type="button"
                className="assistant__head-button"
                data-test-id="assistant-new"
                disabled={working || !chat.items.length}
                onClick={startOver}>New chat</button>
        {host.conversations ? (
          <button type="button"
                  className="assistant__head-button"
                  data-test-id="assistant-history-open"
                  aria-pressed={history}
                  disabled={working}
                  data-tooltip="Your earlier conversations on this site"
                  onClick={() => setHistory(!history)}>History</button>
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
                  onClick={() => setFolded(!folded)}>{folded ? '▴' : '▾'}</button>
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
      {onboarding ? <OnboardingLine line={onboarding}
                                    items={chat.items}
                                    working={working} /> : null}
      {listShown && history && host.conversations ? (
        <History path={host.conversations}
                 current={chat.id ?? null}
                 onClose={() => setHistory(false)}
                 onOpen={(state) => {
                   setChat(state);
                   setHistory(false);
                 }} />
      ) : null}
      {listShown && !history ? (
        <div className="assistant__list"
             ref={list}>
          {chat.items.length ? chatSegments(chat.items).map((segment) => (segment.kind === 'steps'
            ? <Steps key={segment.key}
                     tools={segment.tools} />
            : <Item key={segment.key}
                    item={segment.item} />)) : (
            <div className="assistant__empty">
              <p>Ask for what you want on the site — the assistant builds it in a draft you can see here, and publishes only when you say so.</p>
              {SUGGESTIONS.map((suggestion) => (
                <button key={suggestion}
                        type="button"
                        className="assistant__suggestion"
                        onClick={() => {
                          setDraft(suggestion);
                          input.current?.focus();
                        }}>{suggestion}</button>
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
      ) : null}
      <form className="assistant__composer"
            onSubmit={(e) => {
              e.preventDefault();
              void send(draft);
            }}>
        <div className={`assistant__field${dictation.listening ? ' assistant__field--listening' : ''}`}>
          <textarea className="assistant__input"
                    data-test-id="assistant-input"
                    ref={input}
                    value={draft}
                    rows={1}
                    placeholder={working ? 'The assistant is working…' : dictation.listening ? 'Listening…' : dictation.busy ? 'Writing down what you said…' : 'What should change on the site?'}
                    disabled={working}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void send(draft);
                      }
                    }} />
          <div className="assistant__actions">
            {dictation.supported && !working ? (
              <>
                {dictation.listening && !dictation.lang ? (
                  <span className="assistant__clock"
                        data-test-id="assistant-dictation-clock">{clock(dictation.seconds)}</span>
                ) : null}
                {dictation.lang ? (
                  <button type="button"
                          className="assistant__lang"
                          data-test-id="assistant-dictation-lang"
                          data-tooltip="The language you dictate in"
                          onClick={dictation.nextLang}>{dictation.lang.split('-')[0].toUpperCase()}</button>
                ) : null}
                <button type="button"
                        className={`assistant__icon${dictation.listening ? ' assistant__icon--on' : ''}`}
                        data-test-id="assistant-dictate"
                        data-busy={dictation.busy || undefined}
                        aria-pressed={dictation.listening}
                        aria-label={dictation.listening ? 'Stop dictating' : dictation.busy ? 'Writing down what you said' : 'Dictate'}
                        data-tooltip={dictation.listening ? 'Stop — the words appear in a moment'
                          : dictation.lang ? 'Dictate — speak, the words appear here' : 'Dictate in any language — press again when done'}
                        disabled={dictation.busy}
                        onClick={dictation.toggle}>{dictation.busy ? <span className="assistant__spinner" /> : MicIcon}</button>
              </>
            ) : null}
            {working ? (
              <button type="button"
                      className="assistant__icon assistant__icon--send"
                      data-test-id="assistant-stop"
                      aria-label="Stop"
                      data-tooltip="Stop"
                      onClick={() => abort.current?.abort()}>{StopIcon}</button>
            ) : (
              <button type="submit"
                      className="assistant__icon assistant__icon--send"
                      data-test-id="assistant-send"
                      aria-label="Send"
                      disabled={!draft.trim() && !dictation.listening && !dictation.busy}>{SendIcon}</button>
            )}
          </div>
        </div>
        {dictation.problem ? <div className="assistant__hint">{dictation.problem}</div> : null}
      </form>
    </>
  );
  if (placement === 'studio') {
    return (
      <aside className="assistant assistant--studio"
             data-test-id="assistant-panel"
             data-placement={placement}
             data-working={working || undefined}>
        <div className="assistant__chat">
          {nav}
          {conversation}
        </div>
        <AssistantStage chat={chat}
                        working={working}
                        contentId={contentId}
                        onOpen={openDraft}
                        onPick={(text) => void send(text)} />
      </aside>
    );
  }
  return (
    <aside className={`assistant assistant--${placement}${listShown ? '' : ' assistant--folded'}`}
           data-test-id="assistant-panel"
           data-placement={placement}
           data-working={working || undefined}>
      {conversation}
    </aside>
  );
}

