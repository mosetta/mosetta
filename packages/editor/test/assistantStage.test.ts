// The assistant's stage, read off its conversation: the draft it works on (and how many changes
// landed on it), the code it writes and the draft build of it, the screenshots, the pictures it
// copied in — and which of them the newest step belongs to.
import { describe, expect, it } from 'vitest';
import { AssistantChatModel, EMPTY_CHAT } from '../tiles/workbench/assistantChat';
import type { IChatState, TChatEvent } from '../tiles/workbench/assistantChat';
import { AssistantStageModel } from '../tiles/workbench/assistantStage';

const run = (events: readonly TChatEvent[], from: IChatState = AssistantChatModel.withUserMessage(EMPTY_CHAT, 'go')): IChatState => events.reduce<IChatState>(AssistantChatModel.reduce, from);

describe('the assistant\'s stage', () => {
  it('nothing done yet: nothing to show — the site as it is stands in', () => {
    const stage = AssistantStageModel.fromItems(run([{ type: 'thinking' }]).items);
    expect(AssistantStageModel.scenesOf(stage)).toEqual([]);
    expect(stage.latest).toBeNull();
  });

  it('a page made, then changed: its draft, a new look after each change', () => {
    let chat = run([
      { type: 'tool', id: 'a', name: 'create_page', args: { site: 's', name: 'about', pattern: '/about' } },
      { type: 'tool_result', id: 'a', name: 'create_page', ok: true, text: '{"draftId":"d-about-1","started":"preset"}' },
    ]);
    expect(AssistantStageModel.fromItems(chat.items).page).toEqual({ kind: 'pages', name: 'about', draftId: 'd-about-1', edits: 1 });
    chat = run([
      { type: 'tool', id: 'b', name: 'edit_draft', args: { name: 'about', draftId: 'd-about-1', seq: 1, ops: [{}] } },
      { type: 'tool_result', id: 'b', name: 'edit_draft', ok: true, text: '{"seq":2}' },
      { type: 'tool', id: 'c', name: 'edit_draft', args: { name: 'about', draftId: 'd-about-1', seq: 2, ops: [{}] } },
      { type: 'tool_result', id: 'c', name: 'edit_draft', ok: false, text: 'seq moved' },
    ], chat);
    const stage = AssistantStageModel.fromItems(chat.items);
    expect(stage.page, 'a failed change is no new look').toEqual({ kind: 'pages', name: 'about', draftId: 'd-about-1', edits: 2 });
    expect(stage.latest).toBe('page');
    chat = run([
      { type: 'tool', id: 'd', name: 'publish_page', args: { name: 'about', draftId: 'd-about-1' } },
      { type: 'tool_result', id: 'd', name: 'publish_page', ok: true, text: '{"rev":1}' },
    ], chat);
    expect(AssistantStageModel.fromItems(chat.items).page, 'published: the page as it is now').toEqual({ kind: 'pages', name: 'about', draftId: null, edits: 3 });
  });

  it('another page\'s draft takes the stage over, counted from none', () => {
    const chat = run([
      { type: 'tool', id: 'a', name: 'edit_draft', args: { name: 'home', draftId: 'd1', ops: [] } },
      { type: 'tool_result', id: 'a', name: 'edit_draft', ok: true, text: '{}' },
      { type: 'tool', id: 'b', name: 'edit_draft', args: { kind: 'prefabs', name: 'header', draftId: 'd2', ops: [] } },
      { type: 'tool_result', id: 'b', name: 'edit_draft', ok: true, text: '{}' },
    ]);
    expect(AssistantStageModel.fromItems(chat.items).page).toEqual({ kind: 'prefabs', name: 'header', draftId: 'd2', edits: 1 });
  });

  it('code: the files as they are written, the one being written now, a draft build\'s look', () => {
    let chat = run([{ type: 'writing', id: 'w', name: 'edit_code', chars: 9000 }]);
    let stage = AssistantStageModel.fromItems(chat.items, chat.live);
    expect(stage.code).toEqual({ files: [], writing: 9000, override: null });
    expect(stage.latest).toBe('code');
    chat = run([
      { type: 'tool', id: 'w', name: 'edit_code', args: { base: null, write: { 'tiles/hero/hero.component.tsx': 'x', 'tiles/card/card.component.tsx': 'y' } } },
      { type: 'tool_result', id: 'w', name: 'edit_code', ok: true, text: '{"snapshot":1}' },
      { type: 'tool', id: 'e', name: 'edit_code', args: { base: 1, edits: [{ path: 'tiles/card/card.component.tsx', old: 'y', new: 'z' }] } },
      { type: 'tool_result', id: 'e', name: 'edit_code', ok: true, text: '{"snapshot":2}' },
      { type: 'tool', id: 'b', name: 'build_draft', args: { note: 'first look' } },
      { type: 'tool_result', id: 'b', name: 'build_draft', ok: true, text: '{"ok":true,"draft":3,"version":"0.0.2","blocks":["hero","card"],"override":"site@0.0.2-d3","look":"https://x/look"}' },
    ], chat);
    stage = AssistantStageModel.fromItems(chat.items, chat.live);
    expect(stage.code).toEqual({ files: ['tiles/card/card.component.tsx', 'tiles/hero/hero.component.tsx'], writing: null, override: 'site@0.0.2-d3' });
  });

  it('screenshots and pictures: the newest look, every picture copied in — the stage follows the newest step', () => {
    const shots = [{ url: 'https://cdn/1.jpg', caption: 'desktop' }, { url: 'https://cdn/2.jpg', caption: 'phone' }];
    let chat = run([
      { type: 'tool', id: 'l', name: 'look_at_page', args: { url: 'https://old.site/' } },
      { type: 'tool_result', id: 'l', name: 'look_at_page', ok: true, text: '{}', pictures: shots },
    ]);
    expect(AssistantStageModel.fromItems(chat.items).latest).toBe('look');
    chat = run(['p1', 'p2'].flatMap((id): TChatEvent[] => [
      { type: 'tool', id, name: 'upload_media_from_url', args: { source: `https://old.site/${id}.png` } },
      { type: 'tool_result', id, name: 'upload_media_from_url', ok: true, text: `{"url":"https://cdn/media/${id}.png","type":"image/png","size":10}` },
    ]), chat);
    const stage = AssistantStageModel.fromItems(chat.items);
    expect(stage.look).toEqual(shots);
    expect(stage.pictures).toEqual(['https://cdn/media/p1.png', 'https://cdn/media/p2.png']);
    expect(stage.latest).toBe('pictures');
    expect(AssistantStageModel.scenesOf(stage)).toEqual(['look', 'pictures']);
  });

  it('options: shown side by side, the newest scene; the person\'s pick marks one', () => {
    let chat = run([
      { type: 'tool', id: 'o', name: 'show_options', args: { question: 'Which first screen?', options: [
        { label: 'Calm', note: 'light, lots of air', name: 'home', draftId: 'd-calm-1' },
        { label: 'Bold', name: 'home', draftId: 'd-bold-1' },
        { label: 'broken' },
      ] } },
      { type: 'tool_result', id: 'o', name: 'show_options', ok: true, text: 'shown' },
      { type: 'text', delta: 'Calm is airy, Bold is loud — pick one.' },
    ]);
    let stage = AssistantStageModel.fromItems(chat.items);
    expect(stage.latest).toBe('options');
    expect(stage.options).toEqual({
      question: 'Which first screen?',
      items: [
        { label: 'Calm', note: 'light, lots of air', doc: { kind: 'pages', name: 'home', draftId: 'd-calm-1' } },
        { label: 'Bold', doc: { kind: 'pages', name: 'home', draftId: 'd-bold-1' } },
      ],
      picked: null,
    });
    chat = AssistantChatModel.withUserMessage(chat, AssistantChatModel.pickMessage(1, 'Bold'));
    stage = AssistantStageModel.fromItems(chat.items);
    expect(AssistantChatModel.pickMessage(1, 'Bold')).toBe('I pick option 2: Bold');
    expect(stage.options?.picked).toBe(1);
    expect(AssistantStageModel.scenesOf(stage)).toEqual(['options']);
  });
});
