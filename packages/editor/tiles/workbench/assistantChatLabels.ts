// Plain-English presentation of assistant tool steps, segment grouping, and live status lines.
import type { IChatState, TChatItem } from './assistantChat';

export type TToolItem = Extract<TChatItem, { kind: 'tool' }>;

/** The conversation as shown: words as they are, every contiguous run of tool steps grouped as one. */
export type TChatSegment
  = | { readonly kind: 'item'; readonly item: Exclude<TChatItem, TToolItem>; readonly key: number }
  | { readonly kind: 'steps'; readonly tools: readonly TToolItem[]; readonly key: number };

type TStepKind = 'lookup' | 'screenshot' | 'picture' | 'code' | 'draft' | 'publish' | 'options' | 'other';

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

const DOING_MANY: Readonly<Record<string, string>> = {
  upload_media_from_url: 'Copying pictures',
  media_upload_url: 'Uploading pictures',
  read_web_page: 'Reading pages',
  look_at_page: 'Looking at pages',
  describe_block: 'Reading blocks\' settings',
  publish_page: 'Publishing',
  create_page: 'Making pages',
};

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

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const kindOf = (name: string): TStepKind => KIND_OF[name] ?? (/^(read|list|describe|search)_/.test(name) ? 'lookup' : 'other');
const charsOf = (n: number): string => (n < 1000 ? String(n) : `${Math.round(n / 1000)}k`);

/** Formats assistant tool calls, step runs, live progress lines, and conversation titles for humans. */
export class AssistantChatPresenter {
  static shortUrl(href: string): string {
    try {
      const url = new URL(href);
      const shown = `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
      return shown.length > 60 ? `${shown.slice(0, 59)}…` : shown;
    } catch {
      // fallback: malformed URL displays its truncated raw string
      return href.slice(0, 60);
    }
  }

  /** What a tool call acts on, in a few words: an address, a page, a block. */
  static toolTarget(args: unknown): string {
    const a = isObject(args) ? args : {};
    return [typeof a.url === 'string' ? AssistantChatPresenter.shortUrl(a.url) : null, a.name, a.node, a.pattern, a.device === 'mobile' ? 'mobile' : null]
      .filter((part): part is string => typeof part === 'string').join(' · ');
  }

  /** A tool call in a few words: what it acts on. */
  static toolSummary(name: string, args: unknown): string {
    const a = isObject(args) ? args : {};
    if (name === 'use_stronger_model') return 'a stronger model takes it on';
    const what = AssistantChatPresenter.toolTarget(args);
    const ops = Array.isArray(a.ops) ? ` — ${a.ops.length} ${a.ops.length === 1 ? 'change' : 'changes'}` : '';
    return `${name.replace(/_/g, ' ')}${what ? ` ${what}` : ''}${ops}`;
  }

  static stepDoing(name: string): string {
    const said = DOING[name];
    if (said) return said;
    const words = name.replace(/_/g, ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }

  /** A run of steps in a line: what they came to, counted by kind. */
  static stepsSummary(tools: readonly { readonly name: string }[]): string {
    const counts = new Map<TStepKind, number>();
    for (const tool of tools) counts.set(kindOf(tool.name), (counts.get(kindOf(tool.name)) ?? 0) + 1);
    return COUNTED.filter(([kind]) => counts.has(kind))
      .map(([kind, one, many]) => `${counts.get(kind)} ${counts.get(kind) === 1 ? one : many}`)
      .join(', ');
  }

  static segments(items: readonly TChatItem[]): TChatSegment[] {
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

  /** The single line describing what the assistant is currently doing while a turn is active. */
  static liveLine(state: IChatState, working: boolean): { readonly text: string; readonly key: string } | null {
    if (!working) return null;
    const live = state.live;
    if (live?.kind === 'writing') {
      return { text: `${AssistantChatPresenter.stepDoing(live.name)}${live.chars ? ` — ${charsOf(live.chars)} characters so far` : '…'}`, key: `writing-${live.id}` };
    }
    const runningLine = AssistantChatPresenter.runningStepLine(state.items);
    if (runningLine) return runningLine;
    const last = state.items[state.items.length - 1];
    if (live?.kind === 'thinking' || last?.kind !== 'assistant') return { text: 'Thinking…', key: 'thinking' };
    return null;
  }

  /** A conversation's title in the history list: the person's first message. */
  static conversationTitleOf(state: IChatState): string {
    const first = state.items.find((item) => item.kind === 'user');
    const words = first?.kind === 'user' ? (first.task ?? first.text).replace(/\s+/g, ' ').trim() : '';
    return words.length > 80 ? `${words.slice(0, 79)}…` : words || 'A conversation';
  }

  private static runningStepLine(items: readonly TChatItem[]): { readonly text: string; readonly key: string } | null {
    const segments = AssistantChatPresenter.segments(items);
    const tail = segments[segments.length - 1];
    if (tail?.kind !== 'steps') return null;
    const running = tail.tools.filter((tool) => tool.status === 'running');
    if (!running.length) return null;
    const latest = running[running.length - 1];
    const same = tail.tools.filter((tool) => tool.name === latest.name);
    if (same.length > 1 && DOING_MANY[latest.name]) {
      const done = same.filter((tool) => tool.status !== 'running').length;
      return { text: `${DOING_MANY[latest.name]} — ${done} of ${same.length} done`, key: `many-${latest.name}` };
    }
    return { text: `${AssistantChatPresenter.stepDoing(latest.name)}${latest.target ? ` · ${latest.target}` : ''}`, key: `tool-${latest.id}` };
  }
}
