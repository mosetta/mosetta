// The assistant's conversation as the workbench holds it: the stream read event by event, the
// assistant's words growing in place, each tool shown with how it went, the history only appended
// to — and what a finished tool call means for the workbench (a draft to read again, or to open).
import { describe, expect, it } from 'vitest';
import {
  chatEvents,
  chatReduce,
  changesContent,
  draftTouched,
  EMPTY_CHAT,
  nodeOfCall,
  toolSummary,
  touchedNodes,
  withUserMessage,
  chatOfKept,
  conversationTitleOf,
} from '../../editor/tiles/workbench/assistantChat';
import { dictationLanguages, withSaid } from '../../editor/tiles/workbench/dictation';
import type { IChatState, TChatEvent } from '../../editor/tiles/workbench/assistantChat';

const stream = (text: string): ReadableStream<Uint8Array> => new ReadableStream({
  start(controller) {
    const bytes = new TextEncoder().encode(text);
    for (let at = 0; at < bytes.length; at += 11) controller.enqueue(bytes.slice(at, at + 11));
    controller.close();
  },
});

describe('the assistant\'s conversation', () => {
  it('a turn: the person\'s words at once, the assistant\'s growing, a tool running then done, the cost added', () => {
    const events: TChatEvent[] = [
      { type: 'message', message: { role: 'user' } },
      { type: 'text', delta: 'Let me ' },
      { type: 'text', delta: 'look.' },
      { type: 'message', message: { role: 'assistant' } },
      { type: 'tool', id: 'c1', name: 'edit_draft', args: { name: 'home', draftId: 'd-1', seq: 2, ops: [{}, {}] } },
      { type: 'tool_result', id: 'c1', name: 'edit_draft', ok: true, text: '{"seq":3}' },
      { type: 'message', message: { role: 'tool' } },
      { type: 'text', delta: 'Done.' },
      { type: 'message', message: { role: 'assistant' } },
      { type: 'done', usage: { cost: 0.0042 } },
    ];
    const state = events.reduce<IChatState>(chatReduce, withUserMessage(EMPTY_CHAT, 'change the title'));
    expect(state.items).toEqual([
      { kind: 'user', text: 'change the title' },
      { kind: 'assistant', text: 'Let me look.' },
      { kind: 'tool', id: 'c1', name: 'edit_draft', summary: 'edit draft home — 2 changes', status: 'ok', result: '{"seq":3}' },
      { kind: 'assistant', text: 'Done.' },
    ]);
    expect(state.history.map((m) => (m as { role: string }).role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(state.cost).toBe(0.0042);
    expect(chatReduce(state, { type: 'error', message: 'the model failed' }).items.at(-1)).toEqual({ kind: 'error', text: 'the model failed' });
  });

  it('the server\'s stream read across chunks that cut lines in half', async () => {
    const got: TChatEvent[] = [];
    for await (const event of chatEvents(stream('data: {"type":"text","delta":"Hel"}\n\ndata: {"type":"text","delta":"lo"}\n\ndata: {"type":"done","usage":{}}\n\n'))) got.push(event);
    expect(got).toEqual([{ type: 'text', delta: 'Hel' }, { type: 'text', delta: 'lo' }, { type: 'done', usage: {} }]);
  });

  it('what a finished tool call means for the workbench', () => {
    expect(draftTouched('edit_draft', { name: 'home', draftId: 'd-1' }, '')).toEqual({ kind: 'pages', name: 'home', draftId: 'd-1', fresh: false });
    expect(draftTouched('save_draft', { name: 'theme', draftId: 'd-2', kind: 'prefabs' }, '')).toEqual({ kind: 'prefabs', name: 'theme', draftId: 'd-2', fresh: false });
    // the answer may come cut for showing; the id is near its start
    expect(draftTouched('create_page', { name: 'about', pattern: '/about' }, '{\n "name": "about",\n "draftId": "4f1c-aa00-9",\n "seq": 1, "preview": "https://…')).toEqual({ kind: 'pages', name: 'about', draftId: '4f1c-aa00-9', fresh: true });
    expect(draftTouched('read_page', { name: 'home' }, '')).toBeNull();
    expect(changesContent('publish_page')).toBe(true);
    expect(changesContent('read_node')).toBe(false);
    expect(toolSummary('read_node', { name: 'home', node: 'pp-title' })).toBe('read node home · pp-title');
    expect(toolSummary('use_stronger_model', { reason: 'a new block' }), 'which model, the person never needs').toBe('a stronger model takes it on');
    expect(toolSummary('look_at_page', { url: 'https://www.fluencypal.com/blog/present-perfect-vs-past-simple?utm=1', device: 'mobile' }))
      .toBe('look at page www.fluencypal.com/blog/present-perfect-vs-past-simple · mobile');
  });

  it('what a tool showed the assistant stays with the tool, to be seen in the conversation', () => {
    const pictures = [{ url: 'https://cdn.example/1.jpg', caption: 'the first screen (desktop, 1280×800)' }];
    const state = [
      { type: 'tool', id: 'c1', name: 'look_at_page', args: { url: 'https://x.example/' } },
      { type: 'tool_result', id: 'c1', name: 'look_at_page', ok: true, text: '{…}', pictures },
      { type: 'message', message: { role: 'user' } },
    ].reduce<IChatState>((s, e) => chatReduce(s, e as TChatEvent), EMPTY_CHAT);
    expect(state.items).toEqual([{ kind: 'tool', id: 'c1', name: 'look_at_page', summary: 'look at page x.example', status: 'ok', result: '{…}', pictures }]);
    expect(state.history, 'the pictures the model saw are kept for the next message').toHaveLength(1);
  });

  it('the block to select: the one a tool is about to touch, then the one an edit touched and still has', () => {
    expect(nodeOfCall('read_node', { name: 'home', node: 'pp-title' })).toBe('pp-title');
    expect(nodeOfCall('edit_draft', { ops: [{ op: 'remove', node: 'gone' }, { op: 'insert', parent: 'pp-column', block: {} }] })).toBe('pp-column');
    expect(nodeOfCall('list_pages', {})).toBeNull();
    const answer = '{\n "seq": 4,\n "done": [\n  "remove old",\n  "insert node-7 into pp-column",\n  "set pp-i18n › values.t51"\n ]}';
    expect(touchedNodes(answer)).toEqual(['node-7', 'pp-i18n']);
  });
});

describe('a conversation kept by the platform', () => {
  it('is named by the person\'s first words, and read back whole — or not at all', () => {
    const state: IChatState = { items: [{ kind: 'assistant', text: 'Hi' }, { kind: 'user', text: '  Make me\n a hero  ' }], history: [], cost: 0 };
    expect(conversationTitleOf(state)).toBe('Make me a hero');
    expect(conversationTitleOf({ ...state, items: [{ kind: 'user', text: 'x'.repeat(200) }] })).toHaveLength(80);
    expect(conversationTitleOf({ ...state, items: [] })).toBe('A conversation');
    expect(chatOfKept({ id: 'c-1', title: 't', updatedAt: '', state: { items: [{ kind: 'user', text: 'hi' }], history: [{ role: 'user', content: 'hi' }], cost: 0.5 } }))
      .toEqual({ id: 'c-1', items: [{ kind: 'user', text: 'hi' }], history: [{ role: 'user', content: 'hi' }], cost: 0.5 });
    expect(chatOfKept({ id: 'c-1', state: { items: 'no' } })).toBeNull();
    expect(chatOfKept(null)).toBeNull();
  });
});

describe('dictation', () => {
  it('a language per primary language of the browser, as it orders them', () => {
    expect(dictationLanguages(['en-US', 'en', 'ru-RU', 'ru'])).toEqual(['en-US', 'ru-RU']);
    expect(dictationLanguages(['de'])).toEqual(['de']);
    expect(dictationLanguages([])).toEqual(['en-US']);
  });

  it('what was said goes after what was typed, one space between', () => {
    expect(withSaid('Make the title  ', 'bigger.')).toBe('Make the title bigger.');
    expect(withSaid('', 'Сделай заголовок крупнее')).toBe('Сделай заголовок крупнее');
    expect(withSaid('typed', '')).toBe('typed');
  });
});
