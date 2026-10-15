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
  toolSummary,
  withUserMessage,
} from '../../editor/modules/workbench/assistantChat';
import type { IChatState, TChatEvent } from '../../editor/modules/workbench/assistantChat';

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
  });
});
