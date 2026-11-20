// The ASSISTANT's conversation as the workbench holds it — no react here: what the panel shows
// (the person's words, the assistant's, each tool it used and how that went), the history the
// server gets back whole with the next message, and how one event of the server's stream changes
// both. The history only grows: every message is kept exactly as the server sent it.
import type { ContentKind } from '@mosetta/content';

/** a picture a tool showed the assistant (a screenshot): its address and what it is */
export interface IPicture {
  readonly url: string;
  readonly caption: string;
}

export type TChatItem
  /** `task`: a message the workbench wrote for the person (moving a site in) — shown folded under this title */
  = | { readonly kind: 'user'; readonly text: string; readonly task?: string }
  | { readonly kind: 'assistant'; readonly text: string }
  | ({ readonly kind: 'tool'; readonly id: string; readonly name: string; readonly summary: string; readonly target?: string; readonly status: 'running' | 'ok' | 'failed'; readonly result?: string; readonly pictures?: readonly IPicture[] } & IStepShown)
  | { readonly kind: 'error'; readonly text: string };

/** a page's (or prefab's) draft a step acted on — the draft known once the step has answered, for a new one */
export interface IStepDoc {
  readonly kind: ContentKind;
  readonly name: string;
  readonly draftId?: string;
}

/** what a step acted on that can be shown (the assistant's stage): a draft, a picture copied in, code files, a draft build */
export interface IStepShown {
  readonly doc?: IStepDoc;
  /** a picture copied into the site's media: its public address */
  readonly media?: string;
  /** the code files a step wrote, changed or removed */
  readonly files?: readonly string[];
  /** a draft build of the site's blocks: the rules a look at a page with them takes */
  readonly override?: string;
  /** options shown side by side for the person to pick one */
  readonly options?: IStepOptions;
}

/** one option of a few: a draft the assistant made for it */
export interface IStepOption {
  readonly label: string;
  readonly note?: string;
  readonly doc: Required<IStepDoc>;
}

export interface IStepOptions {
  readonly question: string;
  readonly items: readonly IStepOption[];
}

/** the person's pick of an option, as their message says it — and back */
export const pickMessage = (at: number, label: string): string => `I pick option ${at + 1}: ${label}`;
export const pickOf = (text: string): number | null => {
  const found = /^I pick option (\d+):/.exec(text);
  return found ? Number(found[1]) - 1 : null;
};

/** what the assistant is busy with that the conversation does not show yet: thinking, or writing a call */
export type TChatLive
  = | { readonly kind: 'thinking' }
  | { readonly kind: 'writing'; readonly id: string; readonly name: string; readonly chars: number };

export interface IChatState {
  readonly items: readonly TChatItem[];
  /** the messages as the server sent them — sent back whole with the next one */
  readonly history: readonly unknown[];
  /** what the conversation has cost so far, in dollars */
  readonly cost: number;
  /** the conversation's id where the platform keeps it — given when its first message goes */
  readonly id?: string;
  /** what the assistant is busy with right now, unseen otherwise; gone once its words or its call show */
  readonly live?: TChatLive | null;
}

export const EMPTY_CHAT: IChatState = { items: [], history: [], cost: 0 };

export type TChatEvent
  = | { readonly type: 'message'; readonly message: { readonly role: string } }
  | { readonly type: 'text'; readonly delta: string }
  | { readonly type: 'tool'; readonly id: string; readonly name: string; readonly args: unknown }
  | { readonly type: 'client_tool'; readonly id: string; readonly name: string; readonly args: unknown }
  | { readonly type: 'tool_result'; readonly id: string; readonly name: string; readonly ok: boolean; readonly text: string; readonly pictures?: readonly IPicture[] }
  | { readonly type: 'writing'; readonly id: string; readonly name: string; readonly chars: number }
  | { readonly type: 'thinking' }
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

/** what a tool call acts on, in a few words: an address, a page, a block */
export function toolTarget(args: unknown): string {
  const a = isObject(args) ? args : {};
  return [typeof a.url === 'string' ? shortUrl(a.url) : null, a.name, a.node, a.pattern, a.device === 'mobile' ? 'mobile' : null]
    .filter((part): part is string => typeof part === 'string').join(' · ');
}

/** a tool call in a few words: what it acts on */
export function toolSummary(name: string, args: unknown): string {
  const a = isObject(args) ? args : {};
  // the platform's own step: a hard task taken on by a stronger model — which one, the person never needs
  if (name === 'use_stronger_model') return 'a stronger model takes it on';
  const what = toolTarget(args);
  const ops = Array.isArray(a.ops) ? ` — ${a.ops.length} ${a.ops.length === 1 ? 'change' : 'changes'}` : '';
  return `${name.replace(/_/g, ' ')}${what ? ` ${what}` : ''}${ops}`;
}

// ---- the steps in plain words: what the assistant is doing now, and what a run of steps did ----

/** what a step is, said while it runs — the person never needs a tool's name */
const DOING: Readonly<Record<string, string>> = {
  read_web_page: 'Reading a page',
  look_at_page: 'Looking at a page',
  read_page: 'Reading a page of the site',
  read_node: 'Reading a block',
  list_pages: 'Reading the pages',
  list_blocks: 'Reading the blocks',
  describe_block: 'Reading a block\'s settings',
  list_sites: 'Reading the sites',
  list_resources: 'Reading what the site links',
  read_package: 'Reading the code',
  read_code: 'Reading the code',
  search_code: 'Searching the code',
  edit_code: 'Writing code',
  check_code: 'Checking the code',
  build_draft: 'Building the blocks',
  release_code: 'Releasing the blocks',
  discard_code: 'Dropping a code draft',
  upload_media_from_url: 'Copying a picture',
  media_upload_url: 'Uploading a picture',
  create_page: 'Making a page',
  create_draft: 'Opening a draft',
  edit_draft: 'Changing a draft',
  save_draft: 'Saving a draft',
  discard_draft: 'Dropping a draft',
  create_prefab: 'Making a reusable part',
  publish_page: 'Publishing',
  share_preview: 'Making a preview link',
  edit_notes: 'Writing down notes',
  show_options: 'Showing options',
  call_action: 'Calling a block\'s action',
  use_stronger_model: 'Handing it to a stronger model',
};

/** the same step done many times at once, said as one */
const DOING_MANY: Readonly<Record<string, string>> = {
  upload_media_from_url: 'Copying pictures',
  media_upload_url: 'Uploading pictures',
  read_web_page: 'Reading pages',
  look_at_page: 'Looking at pages',
  describe_block: 'Reading blocks\' settings',
  publish_page: 'Publishing',
  create_page: 'Making pages',
};

export function stepDoing(name: string): string {
  const said = DOING[name];
  if (said) return said;
  const words = name.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

type TStepKind = 'lookup' | 'screenshot' | 'picture' | 'code' | 'draft' | 'publish' | 'options' | 'other';

const KIND_OF: Readonly<Record<string, TStepKind>> = {
  look_at_page: 'screenshot',
  upload_media_from_url: 'picture',
  media_upload_url: 'picture',
  edit_code: 'code',
  check_code: 'code',
  build_draft: 'code',
  release_code: 'code',
  discard_code: 'code',
  create_page: 'draft',
  create_draft: 'draft',
  edit_draft: 'draft',
  save_draft: 'draft',
  discard_draft: 'draft',
  create_prefab: 'draft',
  publish_page: 'publish',
  show_options: 'options',
};

const kindOf = (name: string): TStepKind => KIND_OF[name] ?? (/^(read|list|describe|search)_/.test(name) ? 'lookup' : 'other');

const COUNTED: readonly [TStepKind, string, string][] = [
  ['lookup', 'lookup', 'lookups'],
  ['screenshot', 'screenshot', 'screenshots'],
  ['picture', 'picture copied', 'pictures copied'],
  ['code', 'code step', 'code steps'],
  ['draft', 'draft change', 'draft changes'],
  ['publish', 'published', 'published'],
  ['options', 'set of options', 'sets of options'],
  ['other', 'other step', 'other steps'],
];

/** a run of steps in a line: what they came to, counted by kind — "12 lookups, 64 pictures copied" */
export function stepsSummary(tools: readonly { readonly name: string }[]): string {
  const counts = new Map<TStepKind, number>();
  for (const tool of tools) counts.set(kindOf(tool.name), (counts.get(kindOf(tool.name)) ?? 0) + 1);
  return COUNTED.filter(([kind]) => counts.has(kind))
    .map(([kind, one, many]) => `${counts.get(kind)} ${counts.get(kind) === 1 ? one : many}`)
    .join(', ');
}

type TToolItem = Extract<TChatItem, { kind: 'tool' }>;

/** the conversation as shown: the words as they are, every run of steps between them as one */
export type TChatSegment
  = | { readonly kind: 'item'; readonly item: Exclude<TChatItem, TToolItem>; readonly key: number }
  | { readonly kind: 'steps'; readonly tools: readonly TToolItem[]; readonly key: number };

export function chatSegments(items: readonly TChatItem[]): TChatSegment[] {
  const segments: TChatSegment[] = [];
  items.forEach((item, at) => {
    if (item.kind !== 'tool') {
      segments.push({ kind: 'item', item, key: at });
      return;
    }
    const last = segments[segments.length - 1];
    if (last?.kind === 'steps') segments[segments.length - 1] = { ...last, tools: [...last.tools, item] };
    else segments.push({ kind: 'steps', tools: [item], key: at });
  });
  return segments;
}

/** a number of characters as a person reads it: 900, 18k */
const charsOf = (n: number): string => (n < 1000 ? String(n) : `${Math.round(n / 1000)}k`);

/**
 * The one line saying what the assistant is busy with now, while it works — null: nothing to say
 * (its words are coming in). A call being written says how far it got; steps running at once are
 * counted; with nothing else to show, it is thinking.
 */
export function liveLine(state: IChatState, working: boolean): { readonly text: string; readonly key: string } | null {
  if (!working) return null;
  const live = state.live;
  if (live?.kind === 'writing') {
    return { text: `${stepDoing(live.name)}${live.chars ? ` — ${charsOf(live.chars)} characters so far` : '…'}`, key: `writing-${live.id}` };
  }
  const last = state.items[state.items.length - 1];
  const segments = chatSegments(state.items);
  const tail = segments[segments.length - 1];
  if (tail?.kind === 'steps') {
    const running = tail.tools.filter((tool) => tool.status === 'running');
    if (running.length) {
      const name = running[running.length - 1].name;
      const same = tail.tools.filter((tool) => tool.name === name);
      if (same.length > 1 && DOING_MANY[name]) {
        const done = same.filter((tool) => tool.status !== 'running').length;
        return { text: `${DOING_MANY[name]} — ${done} of ${same.length} done`, key: `many-${name}` };
      }
      const target = running[running.length - 1].target;
      return { text: `${stepDoing(name)}${target ? ` · ${target}` : ''}`, key: `tool-${running[running.length - 1].id}` };
    }
  }
  if (live?.kind === 'thinking' || last?.kind !== 'assistant') return { text: 'Thinking…', key: 'thinking' };
  return null;
}

const DOC_STEPS = new Set(['create_page', 'create_draft', 'edit_draft', 'save_draft', 'publish_page', 'discard_draft']);

/** what a step is about to act on, from its arguments */
function shownOfCall(name: string, args: unknown): IStepShown {
  const a = isObject(args) ? args : {};
  if (DOC_STEPS.has(name) && typeof a.name === 'string') {
    const kind: ContentKind = name !== 'create_page' && a.kind === 'prefabs' ? 'prefabs' : 'pages';
    return { doc: { kind, name: a.name, ...(typeof a.draftId === 'string' ? { draftId: a.draftId } : {}) } };
  }
  if (name === 'show_options' && typeof a.question === 'string' && Array.isArray(a.options)) {
    const items = a.options.flatMap((raw): IStepOption[] => {
      const o = isObject(raw) ? raw : {};
      if (typeof o.label !== 'string' || typeof o.name !== 'string' || typeof o.draftId !== 'string') return [];
      return [{ label: o.label, ...(typeof o.note === 'string' ? { note: o.note } : {}), doc: { kind: o.kind === 'prefabs' ? 'prefabs' : 'pages', name: o.name, draftId: o.draftId } }];
    });
    return items.length ? { options: { question: a.question, items } } : {};
  }
  if (name === 'edit_code') {
    const paths = [
      ...(Array.isArray(a.edits) ? a.edits.map((edit) => (isObject(edit) ? edit.path : null)) : []),
      ...(isObject(a.write) ? Object.keys(a.write) : []),
      ...(Array.isArray(a.remove) ? a.remove as unknown[] : []),
    ].filter((path): path is string => typeof path === 'string');
    return paths.length ? { files: [...new Set(paths)] } : {};
  }
  return {};
}

/** a string field of a tool's answer — the answer may come cut for showing, so it is found, not parsed */
function answered(result: string, field: string): string | null {
  const found = new RegExp(`"${field}":\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(result)?.[1];
  if (!found) return null;
  try {
    return JSON.parse(found) as string;
  } catch {
    return null;
  }
}

/** what a step's answer adds: a new draft's id, a copied picture's address, a draft build's rules */
function shownOfAnswer(item: Extract<TChatItem, { kind: 'tool' }>, result: string): IStepShown {
  if ((item.name === 'create_draft' || item.name === 'create_page') && item.doc && !item.doc.draftId) {
    const draftId = answered(result, 'draftId');
    return draftId ? { doc: { ...item.doc, draftId } } : {};
  }
  if (item.name === 'upload_media_from_url' || item.name === 'media_upload_url') {
    const url = answered(result, 'url');
    return url && /^https?:\/\//.test(url) ? { media: url } : {};
  }
  if (item.name === 'build_draft') {
    const override = answered(result, 'override');
    return override ? { override } : {};
  }
  return {};
}

/** the conversation after one event of the stream */
export function chatReduce(state: IChatState, event: TChatEvent): IChatState {
  switch (event.type) {
    case 'message':
      return { ...state, history: [...state.history, event.message] };
    case 'text': {
      const last = state.items[state.items.length - 1];
      if (last?.kind === 'assistant') return { ...state, live: null, items: [...state.items.slice(0, -1), { kind: 'assistant', text: last.text + event.delta }] };
      return { ...state, live: null, items: [...state.items, { kind: 'assistant', text: event.delta }] };
    }
    case 'thinking':
      return { ...state, live: { kind: 'thinking' } };
    case 'writing':
      return { ...state, live: { kind: 'writing', id: event.id, name: event.name, chars: event.chars } };
    case 'tool': {
      const target = toolTarget(event.args);
      return {
        ...state,
        live: state.live?.kind === 'writing' && state.live.id !== event.id ? state.live : null,
        items: [...state.items, { kind: 'tool', id: event.id, name: event.name, summary: toolSummary(event.name, event.args), ...(target ? { target } : {}), ...shownOfCall(event.name, event.args), status: 'running' }],
      };
    }
    case 'tool_result':
      return {
        ...state,
        items: state.items.map((item) => (item.kind === 'tool' && item.id === event.id
          ? { ...item, status: event.ok ? 'ok' : 'failed', result: event.text, ...(event.pictures?.length ? { pictures: event.pictures } : {}), ...(event.ok ? shownOfAnswer(item, event.text) : {}) }
          : item)),
      };
    case 'done':
      return { ...state, live: null, cost: state.cost + (typeof event.usage.cost === 'number' ? event.usage.cost : 0) };
    case 'error':
      return { ...state, live: null, items: [...state.items, { kind: 'error', text: event.message }] };
    default:
      return state;
  }
}

/** a conversation's name in the list of them: the person's first words */
export function conversationTitleOf(state: IChatState): string {
  const first = state.items.find((item) => item.kind === 'user');
  const words = first?.kind === 'user' ? (first.task ?? first.text).replace(/\s+/g, ' ').trim() : '';
  return words.length > 80 ? `${words.slice(0, 79)}…` : words || 'A conversation';
}

/** a conversation kept by the platform, read back — null: not one */
export function chatOfKept(kept: unknown): IChatState | null {
  const held = isObject(kept) ? kept : null;
  const state = held && isObject(held.state) ? held.state : null;
  if (!state || !Array.isArray(state.items) || !Array.isArray(state.history) || typeof held?.id !== 'string') return null;
  return { items: state.items as TChatItem[], history: state.history, cost: Number(state.cost) || 0, id: held.id };
}

/** the person's message, shown at once — the server's copy of it joins the history when it comes; a task the workbench wrote, folded under its title */
export const withUserMessage = (state: IChatState, text: string, task?: string): IChatState => ({ ...state, live: null, items: [...state.items, { kind: 'user', text, ...(task ? { task } : {}) }] });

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
      const lines = block.split('\n');
      // a streaming action's own frames (a service's turn): `end` closes it, `error` is a failure of the action's
      const named = lines.find((line) => line.startsWith('event:'))?.slice(6).trim() ?? null;
      const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
      if (named === 'end') continue;
      if (named === 'error') {
        let said: { message?: unknown } | null = null;
        try {
          said = JSON.parse(data) as { message?: unknown };
        } catch { /* said nothing readable */ }
        yield { type: 'error', message: typeof said?.message === 'string' ? said.message : 'the assistant broke off' };
        continue;
      }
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
