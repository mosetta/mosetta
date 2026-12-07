// Pure mode persistence and step-pinned inline preview snapshot derivation for /workbench/assistant.
import type { TContentKind } from '@mosetta/content';
import { AssistantChatModel } from './assistantChat';
import type { IChatState, IStepOptions, TChatItem } from './assistantChat';
import type { TToolItem } from './assistantChatLabels';
import type { IStageOptions } from './assistantStage';

export type TAssistantMode = 'feed' | 'playground';

export const ASSISTANT_MODE_PARAM = 'mode';
export const ASSISTANT_MODE_KEY = 'mosetta-workbench-assistant-mode';
export const LEGACY_ASSISTANT_OPEN_KEY = 'mosetta-workbench-assistant-open';

/** Immutable snapshot of the page/prefab revision or draft produced by one tool run. */
export interface IFeedPinnedPage {
  readonly stepId: string;
  readonly kind: TContentKind;
  readonly name: string;
  readonly draftId: string | null;
  readonly revision: number | null;
  readonly label: string;
  readonly stepEditCount: number;
  readonly hasNewer: boolean;
}

export interface IFeedPinnedCode {
  readonly stepId: string;
  readonly files: readonly string[];
  readonly override: string;
}

export interface IFeedStepCard {
  readonly page: IFeedPinnedPage | null;
  readonly code: IFeedPinnedCode | null;
  readonly options: IStageOptions | null;
}

function parseMode(raw: string | null | undefined): TAssistantMode | null {
  if (raw === 'feed' || raw === 'playground') return raw;
  return null;
}

function parsePublishedRevision(result: string | undefined): number | null {
  if (!result) return null;
  const match = /"(?:live|rev|revision)":\s*([1-9]\d*)/.exec(result);
  return match ? Number(match[1]) : null;
}

function resolveOptionsPick(options: IStepOptions, laterItems: readonly TChatItem[]): IStageOptions {
  for (const item of laterItems) {
    if (item.kind !== 'user') continue;
    const picked = AssistantChatModel.pickOf(item.text);
    if (picked !== null && picked < options.items.length) return { ...options, picked };
  }
  return { ...options, picked: null };
}

function hasLaterTouch(laterItems: readonly TChatItem[], kind: TContentKind, name: string): boolean {
  return laterItems.some((item) => item.kind === 'tool'
    && item.status === 'ok'
    && item.doc?.kind === kind
    && item.doc.name === name);
}

function nextPinnedPage(
  current: Omit<IFeedPinnedPage, 'hasNewer'> | null,
  tool: TToolItem,
): Omit<IFeedPinnedPage, 'hasNewer'> | null {
  if (!tool.doc || tool.status !== 'ok') return current;
  const stepEditCount = (current?.stepEditCount ?? 0) + 1;
  if (tool.name === 'publish_page') {
    const rev = parsePublishedRevision(tool.result);
    return {
      stepId: tool.id,
      kind: tool.doc.kind,
      name: tool.doc.name,
      draftId: null,
      revision: rev,
      label: rev !== null ? `published r${rev}` : 'published',
      stepEditCount,
    };
  }
  if (!tool.doc.draftId || tool.name === 'discard_draft') return current;
  return {
    stepId: tool.id,
    kind: tool.doc.kind,
    name: tool.doc.name,
    draftId: tool.doc.draftId,
    revision: null,
    label: `draft ${tool.doc.draftId.slice(0, 8)}`,
    stepEditCount,
  };
}

/** Pure helpers for Assistant Feed/Playground mode and step-pinned preview snapshots. */
export class AssistantFeedModel {
  static readMode(search: string, storage?: Pick<Storage, 'getItem'> | null): TAssistantMode {
    const fromUrl = parseMode(new URLSearchParams(search).get(ASSISTANT_MODE_PARAM));
    if (fromUrl) return fromUrl;
    try {
      const fromStorage = parseMode(storage?.getItem(ASSISTANT_MODE_KEY));
      if (fromStorage) return fromStorage;
    } catch {
      // fallback: denied storage uses default fullscreen feed mode
    }
    return 'feed';
  }

  static writeMode(mode: TAssistantMode, win?: {
    readonly localStorage?: Pick<Storage, 'setItem'>;
    readonly location?: Pick<Location, 'href'>;
    readonly history?: Pick<History, 'replaceState' | 'state'>;
  }): void {
    try {
      win?.localStorage?.setItem(ASSISTANT_MODE_KEY, mode);
    } catch {
      // safe: storage denied; mode lives in URL/memory for the session
    }
    try {
      if (!win?.location || !win.history) return;
      const url = new URL(win.location.href);
      if (mode === 'feed') url.searchParams.delete(ASSISTANT_MODE_PARAM);
      else url.searchParams.set(ASSISTANT_MODE_PARAM, mode);
      win.history.replaceState(win.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // safe: history update skipped in restricted environments
    }
  }

  static clearLegacyDrawerFlag(storage?: Pick<Storage, 'removeItem'> | null): void {
    try {
      storage?.removeItem(LEGACY_ASSISTANT_OPEN_KEY);
    } catch {
      // safe: storage denied
    }
  }

  /**
   * Derives a step-pinned preview snapshot from one contiguous run of tool calls.
   * Later turns never rewrite an earlier step's draftId or revision; `hasNewer` flags
   * when a subsequent step touched the same page/prefab so the card can offer "Open latest".
   */
  static cardOfSegment(tools: readonly TToolItem[], allItems: readonly TChatItem[], segmentStartIndex: number): IFeedStepCard | null {
    const laterItems = allItems.slice(segmentStartIndex + tools.length);
    let page: Omit<IFeedPinnedPage, 'hasNewer'> | null = null;
    let code: IFeedPinnedCode | null = null;
    let rawOptions: IStepOptions | null = null;
    const files: string[] = [];

    for (const tool of tools) {
      if (tool.status === 'failed') continue;
      if (tool.options) rawOptions = tool.options;
      for (const f of tool.files ?? []) if (!files.includes(f)) files.push(f);
      if (tool.override) code = { stepId: tool.id, files: [...files], override: tool.override };
      page = nextPinnedPage(page, tool);
    }

    const pinnedPage: IFeedPinnedPage | null = page
      ? { ...page, hasNewer: hasLaterTouch(laterItems, page.kind, page.name) }
      : null;
    const options = rawOptions ? resolveOptionsPick(rawOptions, laterItems) : null;
    if (!pinnedPage && !code && !options) return null;
    return { page: pinnedPage, code, options };
  }

  /** Returns the latest user prompt text to support retrying after an error item. */
  static lastUserPrompt(state: IChatState): string | null {
    for (let i = state.items.length - 1; i >= 0; i--) {
      const item = state.items[i];
      if (item.kind === 'user' && item.text.trim()) return item.text;
    }
    return null;
  }
}
