// The assistant's conversation as the workbench holds it: the stream read event by event, the
// assistant's words growing in place, each tool shown with how it went, the history only appended
// to — and what a finished tool call means for the workbench (a draft to read again, or to open).
import { describe, expect, it } from 'vitest';
import { AssistantChatModel, AssistantChatPresenter, EMPTY_CHAT } from '../tiles/workbench/assistantChat';
import { Dictation } from '@mosetta/ui';
import type { IChatState, TChatEvent } from '../tiles/workbench/assistantChat';
import { heldRolePalettes, PaletteRoleActions, roleRouteOf } from '../tiles/workbench/paletteRoles';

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
    const state = events.reduce<IChatState>(AssistantChatModel.reduce, AssistantChatModel.withUserMessage(EMPTY_CHAT, 'change the title'));
    expect(state.items).toEqual([
      { kind: 'user', text: 'change the title' },
      { kind: 'assistant', text: 'Let me look.' },
      { kind: 'tool', id: 'c1', name: 'edit_draft', summary: 'edit draft home — 2 changes', target: 'home', doc: { kind: 'pages', name: 'home', draftId: 'd-1' }, status: 'ok', result: '{"seq":3}' },
      { kind: 'assistant', text: 'Done.' },
    ]);
    expect(state.history.map((m) => (m as { role: string }).role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(state.cost).toBe(0.0042);
    expect(AssistantChatModel.reduce(state, { type: 'error', message: 'the model failed' }).items.at(-1)).toEqual({ kind: 'error', text: 'the model failed' });
  });

  it('while it works, one line says what it is busy with: thinking, a call being written, steps running at once', () => {
    let state = AssistantChatModel.withUserMessage(EMPTY_CHAT, 'move my site');
    expect(AssistantChatPresenter.liveLine(state, true), 'nothing came yet').toEqual({ text: 'Thinking…', key: 'thinking' });
    expect(AssistantChatPresenter.liveLine(state, false), 'not working: no line').toBeNull();
    state = AssistantChatModel.reduce(state, { type: 'thinking' });
    expect(AssistantChatPresenter.liveLine(state, true)?.text).toBe('Thinking…');
    state = AssistantChatModel.reduce(state, { type: 'text', delta: 'Writing the blocks.' });
    expect(state.live, 'its words came in').toBeNull();
    expect(AssistantChatPresenter.liveLine(state, true), 'the words themselves show it').toBeNull();
    state = AssistantChatModel.reduce(state, { type: 'writing', id: 'w1', name: 'edit_code', chars: 0 });
    expect(AssistantChatPresenter.liveLine(state, true)?.text).toBe('Writing code…');
    state = AssistantChatModel.reduce(state, { type: 'writing', id: 'w1', name: 'edit_code', chars: 18_400 });
    expect(AssistantChatPresenter.liveLine(state, true)).toEqual({ text: 'Writing code — 18k characters so far', key: 'writing-w1' });
    state = AssistantChatModel.reduce(state, { type: 'tool', id: 'w1', name: 'edit_code', args: { path: 'tiles/a.tsx' } });
    expect(state.live, 'the call is written: it shows as a step').toBeNull();
    expect(AssistantChatPresenter.liveLine(state, true)?.text).toBe('Writing code');
    state = AssistantChatModel.reduce(state, { type: 'tool_result', id: 'w1', name: 'edit_code', ok: true, text: 'ok' });
    expect(AssistantChatPresenter.liveLine(state, true)?.text, 'between steps, deciding').toBe('Thinking…');
    for (const id of ['p1', 'p2', 'p3']) state = AssistantChatModel.reduce(state, { type: 'tool', id, name: 'upload_media_from_url', args: { url: `https://fluencypal.com/${id}.png` } });
    state = AssistantChatModel.reduce(state, { type: 'tool_result', id: 'p1', name: 'upload_media_from_url', ok: true, text: 'ok' });
    expect(AssistantChatPresenter.liveLine(state, true)).toEqual({ text: 'Copying pictures — 1 of 3 done', key: 'many-upload_media_from_url' });
    state = AssistantChatModel.reduce(state, { type: 'tool', id: 'l1', name: 'look_at_page', args: { url: 'https://fluencypal.com/blog' } });
    expect(AssistantChatPresenter.liveLine(state, true)?.text).toBe('Looking at a page · fluencypal.com/blog');
    state = AssistantChatModel.reduce(state, { type: 'done', usage: {} });
    expect(state.live).toBeNull();
  });

  it('the steps between the words show as one run, counted by kind', () => {
    const state = [
      { type: 'tool', id: 'a', name: 'read_web_page', args: {} },
      { type: 'tool', id: 'b', name: 'describe_block', args: {} },
      { type: 'tool', id: 'c', name: 'upload_media_from_url', args: {} },
      { type: 'tool', id: 'd', name: 'upload_media_from_url', args: {} },
      { type: 'text', delta: 'Now the page.' },
      { type: 'tool', id: 'e', name: 'create_page', args: {} },
      { type: 'tool', id: 'f', name: 'look_at_page', args: {} },
      { type: 'tool', id: 'g', name: 'publish_page', args: {} },
    ].reduce<IChatState>((s, e) => AssistantChatModel.reduce(s, e as TChatEvent), AssistantChatModel.withUserMessage(EMPTY_CHAT, 'go'));
    const segments = AssistantChatPresenter.segments(state.items);
    expect(segments.map((s) => s.kind)).toEqual(['item', 'steps', 'item', 'steps']);
    const runs = segments.flatMap((s) => (s.kind === 'steps' ? [AssistantChatPresenter.stepsSummary(s.tools)] : []));
    expect(runs).toEqual(['2 lookups, 2 pictures copied', '1 screenshot, 1 draft change, 1 published']);
  });

  it('a task the workbench wrote for the person is theirs to open, and names the conversation', () => {
    const state = AssistantChatModel.withUserMessage(EMPTY_CHAT, 'I am moving my site to mosetta… (4000 characters of answers)', 'Moving fluencypal.com in');
    expect(state.items).toEqual([{ kind: 'user', text: 'I am moving my site to mosetta… (4000 characters of answers)', task: 'Moving fluencypal.com in' }]);
    expect(AssistantChatPresenter.conversationTitleOf(state)).toBe('Moving fluencypal.com in');
  });

  it('the server\'s stream read across chunks that cut lines in half', async () => {
    const got: TChatEvent[] = [];
    for await (const event of AssistantChatModel.events(stream('data: {"type":"text","delta":"Hel"}\n\ndata: {"type":"text","delta":"lo"}\n\ndata: {"type":"done","usage":{}}\n\n'))) got.push(event);
    expect(got).toEqual([{ type: 'text', delta: 'Hel' }, { type: 'text', delta: 'lo' }, { type: 'done', usage: {} }]);
  });

  it('a service\'s turn: the streaming action\'s own frames — a beat and the end are nothing, its failure is an error', async () => {
    const got: TChatEvent[] = [];
    const frames = 'data: {"type":"text","delta":"Hi"}\n\n: beat\n\ndata: {"type":"done","usage":{}}\n\nevent: end\ndata: {}\n\n';
    for await (const event of AssistantChatModel.events(stream(frames))) got.push(event);
    expect(got).toEqual([{ type: 'text', delta: 'Hi' }, { type: 'done', usage: {} }]);
    const failed: TChatEvent[] = [];
    for await (const event of AssistantChatModel.events(stream('event: error\ndata: {"code":"SERVER_ACTION_FAILED","message":"the model is away"}\n\n'))) failed.push(event);
    expect(failed).toEqual([{ type: 'error', message: 'the model is away' }]);
  });

  it('the assistant among the palettes a site is connected to: where its turn is asked, at the site\'s own address', () => {
    const helper = { brand: 'helper', publisher: 'https://helper.example', version: '0.1.0' };
    const assistant = { brand: 'assistant', publisher: 'https://assistant.example', version: '0.2.3', workbench: { assistant: 'assistant.turn' } };
    expect(roleRouteOf([assistant], 'assistant')).toBe('/api/server-action/_ns_assistant_t_server_n_assistant_v_0_2_3/turn');
    expect(roleRouteOf([helper], 'assistant')).toBeNull();
    expect(roleRouteOf([{ ...assistant, workbench: { assistant: '../x' } }], 'assistant')).toBeNull();
    expect(roleRouteOf([helper, assistant], 'assistant'), 'the first that plays the part').toBe('/api/server-action/_ns_assistant_t_server_n_assistant_v_0_2_3/turn');
    expect(roleRouteOf([], 'assistant')).toBeNull();
  });

  it('a palette held as code plays its parts too — unless switched off, or its server runs elsewhere', () => {
    const catalog = [
      { palette: 'own', version: '0.4.0', workbench: { assistant: 'chat.turn' } },
      { palette: 'off', version: '1.0.0', workbench: { assistant: 'chat.turn' } },
      { palette: 'assistant', version: '0.2.3', workbench: { assistant: 'assistant.turn' } },
    ];
    const taken = [{ brand: 'assistant', publisher: 'https://assistant.example', version: '0.2.2', workbench: { assistant: 'assistant.turn' } }];
    const held = heldRolePalettes(catalog, ['off'], taken);
    expect(held).toEqual([{ brand: 'own', version: '0.4.0', workbench: { assistant: 'chat.turn' } }]);
    expect(roleRouteOf(held, 'assistant')).toBe('/api/server-action/_ns_own_t_server_n_chat_v_0_4_0/turn');
    expect(roleRouteOf(held, 'transcribe')).toBeNull();
  });

  it('dictation a palette writes out: its action\'s address, the recording sent as base64, the words back', async () => {
    const dictates = { brand: 'assistant', publisher: 'https://assistant.example', version: '0.2.3', workbench: { assistant: 'assistant.turn', transcribe: 'assistant.transcribe' } };
    expect(roleRouteOf([{ brand: 'helper', version: '0.1.0' }, dictates], 'transcribe')).toBe('/api/server-action/_ns_assistant_t_server_n_assistant_v_0_2_3/transcribe');
    expect(roleRouteOf([], 'transcribe')).toBeNull();
    const sent: unknown[] = [];
    const transcribe = PaletteRoleActions.transcribe('/api/server-action/x/transcribe', (_url, init) => {
      sent.push(JSON.parse(init?.body as string));
      return Promise.resolve(Response.json({ text: 'привет', language: 'ru' }));
    });
    expect(await transcribe(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }))).toBe('привет');
    expect(sent).toEqual([{ audio: 'AQID' }]);
    const refused = PaletteRoleActions.transcribe('/x', () => Promise.resolve(Response.json({ error: { message: 'no speech model here' } }, { status: 500 })));
    await expect(refused(new Blob([]))).rejects.toThrow('no speech model here');
  });

  it('what a finished tool call means for the workbench', () => {
    expect(AssistantChatModel.draftTouched('edit_draft', { name: 'home', draftId: 'd-1' }, '')).toEqual({ kind: 'pages', name: 'home', draftId: 'd-1', fresh: false });
    expect(AssistantChatModel.draftTouched('save_draft', { name: 'theme', draftId: 'd-2', kind: 'prefabs' }, '')).toEqual({ kind: 'prefabs', name: 'theme', draftId: 'd-2', fresh: false });
    // the answer may come cut for showing; the id is near its start
    expect(AssistantChatModel.draftTouched('create_page', { name: 'about', pattern: '/about' }, '{\n "name": "about",\n "draftId": "4f1c-aa00-9",\n "seq": 1, "preview": "https://…')).toEqual({ kind: 'pages', name: 'about', draftId: '4f1c-aa00-9', fresh: true });
    expect(AssistantChatModel.draftTouched('read_page', { name: 'home' }, '')).toBeNull();
    expect(AssistantChatModel.changesContent('publish_page')).toBe(true);
    expect(AssistantChatModel.changesContent('read_node')).toBe(false);
    expect(AssistantChatPresenter.toolSummary('read_node', { name: 'home', node: 'pp-title' })).toBe('read node home · pp-title');
    expect(AssistantChatPresenter.toolSummary('use_stronger_model', { reason: 'a new block' }), 'which model, the person never needs').toBe('a stronger model takes it on');
    expect(AssistantChatPresenter.toolSummary('look_at_page', { url: 'https://www.fluencypal.com/blog/present-perfect-vs-past-simple?utm=1', device: 'mobile' }))
      .toBe('look at page www.fluencypal.com/blog/present-perfect-vs-past-simple · mobile');
  });

  it('what a tool showed the assistant stays with the tool, to be seen in the conversation', () => {
    const pictures = [{ url: 'https://cdn.example/1.jpg', caption: 'the first screen (desktop, 1280×800)' }];
    const state = [
      { type: 'tool', id: 'c1', name: 'look_at_page', args: { url: 'https://x.example/' } },
      { type: 'tool_result', id: 'c1', name: 'look_at_page', ok: true, text: '{…}', pictures },
      { type: 'message', message: { role: 'user' } },
    ].reduce<IChatState>((s, e) => AssistantChatModel.reduce(s, e as TChatEvent), EMPTY_CHAT);
    expect(state.items).toEqual([{ kind: 'tool', id: 'c1', name: 'look_at_page', summary: 'look at page x.example', target: 'x.example', status: 'ok', result: '{…}', pictures }]);
    expect(state.history, 'the pictures the model saw are kept for the next message').toHaveLength(1);
  });

  it('the block to select: the one a tool is about to touch, then the one an edit touched and still has', () => {
    expect(AssistantChatModel.nodeOfCall('read_node', { name: 'home', node: 'pp-title' })).toBe('pp-title');
    expect(AssistantChatModel.nodeOfCall('edit_draft', { ops: [{ op: 'remove', node: 'gone' }, { op: 'insert', parent: 'pp-column', block: {} }] })).toBe('pp-column');
    expect(AssistantChatModel.nodeOfCall('list_pages', {})).toBeNull();
    const answer = '{\n "seq": 4,\n "done": [\n  "remove old",\n  "insert node-7 into pp-column",\n  "set pp-i18n › values.t51"\n ]}';
    expect(AssistantChatModel.touchedNodes(answer)).toEqual(['node-7', 'pp-i18n']);
  });
});

describe('a conversation kept by the platform', () => {
  it('is named by the person\'s first words, and read back whole — or not at all', () => {
    const state: IChatState = { items: [{ kind: 'assistant', text: 'Hi' }, { kind: 'user', text: '  Make me\n a hero  ' }], history: [], cost: 0 };
    expect(AssistantChatPresenter.conversationTitleOf(state)).toBe('Make me a hero');
    expect(AssistantChatPresenter.conversationTitleOf({ ...state, items: [{ kind: 'user', text: 'x'.repeat(200) }] })).toHaveLength(80);
    expect(AssistantChatPresenter.conversationTitleOf({ ...state, items: [] })).toBe('A conversation');
    expect(AssistantChatModel.fromKept({ id: 'c-1', title: 't', updatedAt: '', state: { items: [{ kind: 'user', text: 'hi' }], history: [{ role: 'user', content: 'hi' }], cost: 0.5 } }))
      .toEqual({ id: 'c-1', items: [{ kind: 'user', text: 'hi' }], history: [{ role: 'user', content: 'hi' }], cost: 0.5 });
    expect(AssistantChatModel.fromKept({ id: 'c-1', state: { items: 'no' } })).toBeNull();
    expect(AssistantChatModel.fromKept(null)).toBeNull();
  });
});

describe('dictation', () => {
  it('a language per primary language of the browser, as it orders them', () => {
    expect(Dictation.languages(['en-US', 'en', 'ru-RU', 'ru'])).toEqual(['en-US', 'ru-RU']);
    expect(Dictation.languages(['de'])).toEqual(['de']);
    expect(Dictation.languages([])).toEqual(['en-US']);
  });

  it('what was said goes after what was typed, one space between', () => {
    expect(Dictation.appendTranscript('Make the title  ', 'bigger.')).toBe('Make the title bigger.');
    expect(Dictation.appendTranscript('', 'Сделай заголовок крупнее')).toBe('Сделай заголовок крупнее');
    expect(Dictation.appendTranscript('typed', '')).toBe('typed');
  });
});
