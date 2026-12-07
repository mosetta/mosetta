import { describe, expect, it } from 'vitest';
import { AssistantFeedModel, ASSISTANT_MODE_KEY, LEGACY_ASSISTANT_OPEN_KEY } from '../../../packages/editor/tiles/workbench/assistantFeedModel';
import type { TChatItem } from '../../../packages/editor/tiles/workbench/assistantChat';

describe('PM-0008 AssistantFeedModel', () => {
  it('defaults to fullscreen feed mode, respects URL and storage overrides, and cleans legacy drawer flag', () => {
    const store = new Map<string, string>([[LEGACY_ASSISTANT_OPEN_KEY, '1']]);
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };

    expect(AssistantFeedModel.readMode('', storage)).toBe('feed');
    AssistantFeedModel.clearLegacyDrawerFlag(storage);
    expect(store.has(LEGACY_ASSISTANT_OPEN_KEY)).toBe(false);

    let replacedUrl = '';
    const win = {
      localStorage: storage,
      location: { href: 'https://shop.mosetta.dev/workbench/assistant' },
      history: {
        state: null,
        replaceState: (_s: unknown, _t: string, url?: string | URL | null) => {
          replacedUrl = String(url ?? '');
        },
      },
    };
    AssistantFeedModel.writeMode('playground', win);
    expect(store.get(ASSISTANT_MODE_KEY)).toBe('playground');
    expect(replacedUrl).toBe('/workbench/assistant?mode=playground');
    expect(AssistantFeedModel.readMode('', storage)).toBe('playground');
    expect(AssistantFeedModel.readMode('?mode=feed', storage)).toBe('feed');

    AssistantFeedModel.writeMode('feed', { ...win, location: { href: 'https://shop.mosetta.dev/workbench/assistant?mode=playground' } });
    expect(replacedUrl).toBe('/workbench/assistant');
  });

  it('pins each step preview card to its own draft/revision and never overwrites earlier turns', () => {
    const tool1: Extract<TChatItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'call-1',
      name: 'create_draft',
      summary: 'create draft home',
      status: 'ok',
      doc: { kind: 'pages', name: 'home', draftId: 'draft-v1' },
    };
    const tool2: Extract<TChatItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'call-2',
      name: 'create_draft',
      summary: 'create draft home',
      status: 'ok',
      doc: { kind: 'pages', name: 'home', draftId: 'draft-v2' },
    };
    const tool3: Extract<TChatItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'call-3',
      name: 'publish_page',
      summary: 'publish page home',
      status: 'ok',
      result: '{"ok":true,"live":4}',
      doc: { kind: 'pages', name: 'home' },
    };
    const items: TChatItem[] = [
      { kind: 'user', text: 'Build v1' },
      tool1,
      { kind: 'assistant', text: 'Built draft v1.' },
      { kind: 'user', text: 'Try v2' },
      tool2,
      { kind: 'assistant', text: 'Built draft v2.' },
      { kind: 'user', text: 'Publish it' },
      tool3,
      { kind: 'assistant', text: 'Published r4.' },
    ];

    const card1 = AssistantFeedModel.cardOfSegment([tool1], items, 1);
    const card2 = AssistantFeedModel.cardOfSegment([tool2], items, 4);
    const card3 = AssistantFeedModel.cardOfSegment([tool3], items, 7);

    expect(card1?.page).toMatchObject({ stepId: 'call-1', name: 'home', draftId: 'draft-v1', revision: null, hasNewer: true });
    expect(card2?.page).toMatchObject({ stepId: 'call-2', name: 'home', draftId: 'draft-v2', revision: null, hasNewer: true });
    expect(card3?.page).toMatchObject({ stepId: 'call-3', name: 'home', draftId: null, revision: 4, label: 'published r4', hasNewer: false });
    expect(AssistantFeedModel.lastUserPrompt({ items, history: [], cost: 0 })).toBe('Publish it');
  });
});
