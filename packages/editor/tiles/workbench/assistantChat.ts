// The ASSISTANT's conversation as the workbench holds it — no react here: what the panel shows
// (the person's words, the assistant's, each tool it used and how that went), the history the
// server gets back whole with the next message, and how one event of the server's stream changes
// both. The history only grows: every message is kept exactly as the server sent it.
import type { ContentKind } from '@mosetta/content';

export const ASSISTANT_PATH = '/__mosetta__/assistant';
/** where the platform keeps a person's conversations on this site, past a closed tab */
export const CONVERSATIONS_PATH = '/__mosetta__/conversations';

/** a picture a tool showed the assistant (a screenshot): its address and what it is */
export interface IPicture {
  readonly url: string;
  readonly caption: string;
}

export type TChatItem
  = | { readonly kind: 'user'; readonly text: string }
  | { readonly kind: 'assistant'; readonly text: string }
  | { readonly kind: 'tool'; readonly id: string; readonly name: string; readonly summary: string; readonly status: 'running' | 'ok' | 'failed'; readonly result?: string; readonly pictures?: readonly IPicture[] }
  | { readonly kind: 'error'; readonly text: string };

export interface IChatState {
  readonly items: readonly TChatItem[];
  /** the messages as the server sent them — sent back whole with the next one */
  readonly history: readonly unknown[];
  /** what the conversation has cost so far, in dollars */
  readonly cost: number;
  /** the conversation's id where the platform keeps it — given when its first message goes */
  readonly id?: string;
}

export const EMPTY_CHAT: IChatState = { items: [], history: [], cost: 0 };

export type TChatEvent
  = | { readonly type: 'message'; readonly message: { readonly role: string } }
  | { readonly type: 'text'; readonly delta: string }
  | { readonly type: 'tool'; readonly id: string; readonly name: string; readonly args: unknown }
  | { readonly type: 'tool_result'; readonly id: string; readonly name: string; readonly ok: boolean; readonly text: string; readonly pictures?: readonly IPicture[] }
  | { readonly type: 'done'; readonly usage: { readonly cost?: number } }
  | { readonly type: 'error'; readonly message: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** an address in a few words: its host and path */
function shortUrl(href: string): string {
  try {
    const url = new URL(href);
    const shown = `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
    return shown.length > 60 ? `${shown.slice(0, 59)}…` : shown;
  } catch {
    return href.slice(0, 60);
  }
}

/** a tool call in a few words: what it acts on */
export function toolSummary(name: string, args: unknown): string {
  const a = isObject(args) ? args : {};
  // the platform's own step: a hard task taken on by a stronger model — which one, the person never needs
  if (name === 'use_stronger_model') return 'a stronger model takes it on';
  const what = [typeof a.url === 'string' ? shortUrl(a.url) : null, a.name, a.node, a.pattern, a.device === 'mobile' ? 'mobile' : null]
    .filter((part): part is string => typeof part === 'string').join(' · ');
  const ops = Array.isArray(a.ops) ? ` — ${a.ops.length} ${a.ops.length === 1 ? 'change' : 'changes'}` : '';
  return `${name.replace(/_/g, ' ')}${what ? ` ${what}` : ''}${ops}`;
}

/** the conversation after one event of the stream */
export function chatReduce(state: IChatState, event: TChatEvent): IChatState {
  switch (event.type) {
    case 'message':
      return { ...state, history: [...state.history, event.message] };
    case 'text': {
      const last = state.items[state.items.length - 1];
      if (last?.kind === 'assistant') return { ...state, items: [...state.items.slice(0, -1), { kind: 'assistant', text: last.text + event.delta }] };
      return { ...state, items: [...state.items, { kind: 'assistant', text: event.delta }] };
    }
    case 'tool':
      return { ...state, items: [...state.items, { kind: 'tool', id: event.id, name: event.name, summary: toolSummary(event.name, event.args), status: 'running' }] };
    case 'tool_result':
      return {
        ...state,
        items: state.items.map((item) => (item.kind === 'tool' && item.id === event.id
          ? { ...item, status: event.ok ? 'ok' : 'failed', result: event.text, ...(event.pictures?.length ? { pictures: event.pictures } : {}) }
          : item)),
      };
    case 'done':
      return { ...state, cost: state.cost + (typeof event.usage.cost === 'number' ? event.usage.cost : 0) };
    case 'error':
      return { ...state, items: [...state.items, { kind: 'error', text: event.message }] };
    default:
      return state;
  }
}

/** a conversation's name in the list of them: the person's first words */
export function conversationTitleOf(state: IChatState): string {
  const first = state.items.find((item) => item.kind === 'user');
  const words = first?.kind === 'user' ? first.text.replace(/\s+/g, ' ').trim() : '';
  return words.length > 80 ? `${words.slice(0, 79)}…` : words || 'A conversation';
}

/** a conversation kept by the platform, read back — null: not one */
export function chatOfKept(kept: unknown): IChatState | null {
  const held = isObject(kept) ? kept : null;
  const state = held && isObject(held.state) ? held.state : null;
  if (!state || !Array.isArray(state.items) || !Array.isArray(state.history) || typeof held?.id !== 'string') return null;
  return { items: state.items as TChatItem[], history: state.history, cost: Number(state.cost) || 0, id: held.id };
}

/** the person's message, shown at once — the server's copy of it joins the history when it comes */
export const withUserMessage = (state: IChatState, text: string): IChatState => ({ ...state, items: [...state.items, { kind: 'user', text }] });

/** the events of a server's stream, as they come */
export async function* chatEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<TChatEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
      const block = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
      if (!data) continue;
      try {
        yield JSON.parse(data) as TChatEvent;
      } catch { /* not an event */ }
    }
  }
}

/** what a finished tool call changed — a draft to reload where it is open, or to open */
export interface IDraftTouched {
  readonly kind: ContentKind;
  readonly name: string;
  readonly draftId: string;
  /** a draft the assistant opened or made: the workbench opens it */
  readonly fresh: boolean;
}

const CHANGING = new Set(['edit_draft', 'save_draft', 'create_draft', 'create_page', 'publish_page', 'discard_draft']);

/** whether a tool changes the site's content — lists are read anew after it */
export const changesContent = (name: string): boolean => CHANGING.has(name);

/** the draft a successful tool call touched, from its arguments and its answer */
export function draftTouched(name: string, args: unknown, result: string): IDraftTouched | null {
  const a = isObject(args) ? args : {};
  const kind: ContentKind = a.kind === 'prefabs' ? 'prefabs' : 'pages';
  if (typeof a.name !== 'string') return null;
  if (name === 'edit_draft' || name === 'save_draft') {
    return typeof a.draftId === 'string' ? { kind, name: a.name, draftId: a.draftId, fresh: false } : null;
  }
  if (name === 'create_draft' || name === 'create_page') {
    // the answer may arrive cut for showing — the id comes first in it
    const draftId = /"draftId":\s*"([a-z0-9-]+)"/.exec(result)?.[1];
    return draftId ? { kind: name === 'create_page' ? 'pages' : kind, name: a.name, draftId, fresh: true } : null;
  }
  return null;
}

/**
 * The blocks an edit touched and still has — what the canvas shows selected once the edit lands:
 * read off the edit's own account (`set <id> › …`, `insert <id> into …`, `move <id> into …`).
 */
export function touchedNodes(result: string): string[] {
  const ids: string[] = [];
  for (const m of result.matchAll(/"(?:set|unset|insert|move) ([^\s"›]+)/g)) if (!ids.includes(m[1])) ids.push(m[1]);
  return ids;
}

/** the block a tool is about to look at or change — selected in the canvas while it works */
export function nodeOfCall(name: string, args: unknown): string | null {
  const a = isObject(args) ? args : {};
  if (name === 'read_node' && typeof a.node === 'string') return a.node;
  if (name === 'edit_draft' && Array.isArray(a.ops)) {
    for (const op of a.ops) {
      if (!isObject(op)) continue;
      if (typeof op.node === 'string' && op.op !== 'remove') return op.node;
      if (typeof op.parent === 'string') return op.parent;
    }
  }
  return null;
}
