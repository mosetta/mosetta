// The ASSISTANT's conversation state, SSE stream decoder, reducer, and tool-effect extraction.
import { Errors } from '@mosetta/core';
import type { ContentKind } from '@mosetta/content';
import { AssistantChatCodec } from './assistantChatCodec';
import { AssistantChatPresenter } from './assistantChatLabels';
import type { TChatSegment } from './assistantChatLabels';

export { AssistantChatCodec, AssistantChatPresenter };
export type { TChatSegment };

/** a picture a tool showed the assistant (a screenshot): its address and what it is */
export interface IPicture {
  readonly url: string;
  readonly caption: string;
}

/** a page's (or prefab's) draft a step acted on — the draft known once the step has answered, for a new one */
export interface IStepDoc {
  readonly kind: ContentKind;
  readonly name: string;
  readonly draftId?: string;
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

/** what a step acted on that can be shown (the assistant's stage): a draft, a picture copied in, code files, a draft build */
export interface IStepShown {
  readonly doc?: IStepDoc;
  readonly media?: string;
  readonly files?: readonly string[];
  readonly override?: string;
  readonly options?: IStepOptions;
}

export type TChatItem
  = | { readonly kind: 'user'; readonly text: string; readonly task?: string }
  | { readonly kind: 'assistant'; readonly text: string }
  | ({ readonly kind: 'tool'; readonly id: string; readonly name: string; readonly summary: string; readonly target?: string; readonly status: 'running' | 'ok' | 'failed'; readonly result?: string; readonly pictures?: readonly IPicture[] } & IStepShown)
  | { readonly kind: 'error'; readonly text: string };

/** what the assistant is busy with that the conversation does not show yet: thinking, or writing a call */
export type TChatLive
  = | { readonly kind: 'thinking' }
  | { readonly kind: 'writing'; readonly id: string; readonly name: string; readonly chars: number };

export interface IChatState {
  readonly items: readonly TChatItem[];
  readonly history: readonly unknown[];
  readonly cost: number;
  readonly id?: string;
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

/** what a finished tool call changed — a draft to reload where it is open, or to open */
export interface IDraftTouched {
  readonly kind: ContentKind;
  readonly name: string;
  readonly draftId: string;
  readonly fresh: boolean;
}

const CHANGING = new Set(['edit_draft', 'save_draft', 'create_draft', 'create_page', 'publish_page', 'discard_draft']);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Pure state machine, SSE parser, and tool-effect extractor for workbench assistant conversations. */
export class AssistantChatModel {
  static pickMessage(at: number, label: string): string {
    return `I pick option ${at + 1}: ${label}`;
  }

  static pickOf(text: string): number | null {
    const found = /^I pick option (\d+):/.exec(text);
    return found ? Number(found[1]) - 1 : null;
  }

  static reduce(state: IChatState, event: TChatEvent): IChatState {
    switch (event.type) {
      case 'message': return { ...state, history: [...state.history, event.message] };
      case 'text': return AssistantChatModel.reduceText(state, event.delta);
      case 'thinking': return { ...state, live: { kind: 'thinking' } };
      case 'writing': return { ...state, live: { kind: 'writing', id: event.id, name: event.name, chars: event.chars } };
      case 'tool': return AssistantChatModel.reduceTool(state, event);
      case 'client_tool': return state;
      case 'tool_result': return AssistantChatModel.reduceToolResult(state, event);
      case 'done': return { ...state, live: null, cost: state.cost + (typeof event.usage.cost === 'number' ? event.usage.cost : 0) };
      case 'error': return { ...state, live: null, items: [...state.items, { kind: 'error', text: event.message }] };
      default: return Errors.assertNever(event);
    }
  }

  static fromKept(kept: unknown): IChatState | null {
    const held = isObject(kept) ? kept : null;
    const state = held && isObject(held.state) ? held.state : null;
    if (!state || !Array.isArray(state.items) || !Array.isArray(state.history) || typeof held?.id !== 'string') return null;
    return { items: state.items as TChatItem[], history: state.history, cost: Number(state.cost) || 0, id: held.id };
  }

  static withUserMessage(state: IChatState, text: string, task?: string): IChatState {
    return { ...state, live: null, items: [...state.items, { kind: 'user', text, ...(task ? { task } : {}) }] };
  }

  static async *events(body: ReadableStream<Uint8Array>): AsyncGenerator<TChatEvent> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
        const parsed = AssistantChatCodec.parseSseBlock(buffer.slice(0, at));
        buffer = buffer.slice(at + 2);
        if (parsed) yield parsed;
      }
    }
  }

  static changesContent(name: string): boolean {
    return CHANGING.has(name);
  }

  static draftTouched(name: string, args: unknown, result: string): IDraftTouched | null {
    const a = isObject(args) ? args : {};
    const kind: ContentKind = a.kind === 'prefabs' ? 'prefabs' : 'pages';
    if (typeof a.name !== 'string') return null;
    if (name === 'edit_draft' || name === 'save_draft') {
      return typeof a.draftId === 'string' ? { kind, name: a.name, draftId: a.draftId, fresh: false } : null;
    }
    if (name === 'create_draft' || name === 'create_page') {
      const draftId = /"draftId":\s*"([a-z0-9-]+)"/.exec(result)?.[1];
      return draftId ? { kind: name === 'create_page' ? 'pages' : kind, name: a.name, draftId, fresh: true } : null;
    }
    return null;
  }

  static touchedNodes(result: string): string[] {
    const ids: string[] = [];
    for (const m of result.matchAll(/"(?:set|unset|insert|move) ([^\s"›]+)/g)) if (!ids.includes(m[1])) ids.push(m[1]);
    return ids;
  }

  static nodeOfCall(name: string, args: unknown): string | null {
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

  private static reduceText(state: IChatState, delta: string): IChatState {
    const last = state.items[state.items.length - 1];
    if (last?.kind === 'assistant') return { ...state, live: null, items: [...state.items.slice(0, -1), { kind: 'assistant', text: last.text + delta }] };
    return { ...state, live: null, items: [...state.items, { kind: 'assistant', text: delta }] };
  }

  private static reduceTool(state: IChatState, event: Extract<TChatEvent, { type: 'tool' }>): IChatState {
    const target = AssistantChatPresenter.toolTarget(event.args);
    return {
      ...state,
      live: state.live?.kind === 'writing' && state.live.id !== event.id ? state.live : null,
      items: [...state.items, {
        kind: 'tool',
        id: event.id,
        name: event.name,
        summary: AssistantChatPresenter.toolSummary(event.name, event.args),
        ...(target ? { target } : {}),
        ...AssistantChatCodec.shownOfCall(event.name, event.args),
        status: 'running',
      }],
    };
  }

  private static reduceToolResult(state: IChatState, event: Extract<TChatEvent, { type: 'tool_result' }>): IChatState {
    return {
      ...state,
      items: state.items.map((item) => (item.kind === 'tool' && item.id === event.id
        ? {
          ...item,
          status: event.ok ? 'ok' : 'failed',
          result: event.text,
          ...(event.pictures?.length ? { pictures: event.pictures } : {}),
          ...(event.ok ? AssistantChatCodec.shownOfAnswer(item, event.text) : {}),
        }
        : item)),
    };
  }
}

/** @deprecated Use AssistantChatModel.pickMessage(...) instead. */
export function pickMessage(at: number, label: string): string {
  return AssistantChatModel.pickMessage(at, label);
}

/** @deprecated Use AssistantChatModel.pickOf(...) instead. */
export function pickOf(text: string): number | null {
  return AssistantChatModel.pickOf(text);
}

/** @deprecated Use AssistantChatPresenter.toolTarget(...) instead. */
export function toolTarget(args: unknown): string {
  return AssistantChatPresenter.toolTarget(args);
}

/** @deprecated Use AssistantChatPresenter.toolSummary(...) instead. */
export function toolSummary(name: string, args: unknown): string {
  return AssistantChatPresenter.toolSummary(name, args);
}

/** @deprecated Use AssistantChatPresenter.stepDoing(...) instead. */
export function stepDoing(name: string): string {
  return AssistantChatPresenter.stepDoing(name);
}

/** @deprecated Use AssistantChatPresenter.stepsSummary(...) instead. */
export function stepsSummary(tools: readonly { readonly name: string }[]): string {
  return AssistantChatPresenter.stepsSummary(tools);
}

/** @deprecated Use AssistantChatPresenter.segments(...) instead. */
export function chatSegments(items: readonly TChatItem[]): TChatSegment[] {
  return AssistantChatPresenter.segments(items);
}

/** @deprecated Use AssistantChatPresenter.liveLine(...) instead. */
export function liveLine(state: IChatState, working: boolean): { readonly text: string; readonly key: string } | null {
  return AssistantChatPresenter.liveLine(state, working);
}

/** @deprecated Use AssistantChatModel.reduce(...) instead. */
export function chatReduce(state: IChatState, event: TChatEvent): IChatState {
  return AssistantChatModel.reduce(state, event);
}

/** @deprecated Use AssistantChatPresenter.conversationTitleOf(...) instead. */
export function conversationTitleOf(state: IChatState): string {
  return AssistantChatPresenter.conversationTitleOf(state);
}

/** @deprecated Use AssistantChatModel.fromKept(...) instead. */
export function chatOfKept(kept: unknown): IChatState | null {
  return AssistantChatModel.fromKept(kept);
}

/** @deprecated Use AssistantChatModel.withUserMessage(...) instead. */
export function withUserMessage(state: IChatState, text: string, task?: string): IChatState {
  return AssistantChatModel.withUserMessage(state, text, task);
}

/** @deprecated Use AssistantChatModel.events(...) instead. */
export function chatEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<TChatEvent> {
  return AssistantChatModel.events(body);
}

/** @deprecated Use AssistantChatModel.changesContent(...) instead. */
export function changesContent(name: string): boolean {
  return AssistantChatModel.changesContent(name);
}

/** @deprecated Use AssistantChatModel.draftTouched(...) instead. */
export function draftTouched(name: string, args: unknown, result: string): IDraftTouched | null {
  return AssistantChatModel.draftTouched(name, args, result);
}

/** @deprecated Use AssistantChatModel.touchedNodes(...) instead. */
export function touchedNodes(result: string): string[] {
  return AssistantChatModel.touchedNodes(result);
}

/** @deprecated Use AssistantChatModel.nodeOfCall(...) instead. */
export function nodeOfCall(name: string, args: unknown): string | null {
  return AssistantChatModel.nodeOfCall(name, args);
}
