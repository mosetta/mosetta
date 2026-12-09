// The settings draft belongs to the workbench: whichever canvas registered it first, it reads and
// writes the node picked last — in whichever canvas. (A duplicate opens a second canvas; the
// draft used to stay bound to the first one.)
import { afterEach, describe, expect, it } from 'vitest';
import { createTestDi, useTestDiCleanup } from '../../testing/src/testing';
import { ensureEditingSession, editingSessionHubOf } from '../../content/src/editing';
import type { IPageDoc } from '../../content/src/model';
import { ensureSettingsDraft } from '../tiles/content/settingsDraft';
import { SETTINGS_DRAFT_TOKEN } from '../../react/src/hooks/useSettingsDraft';

const TEXT = '@mosetta/ui-kit-react@0.0.1/text';
const page = (text: string): IPageDoc => ({
  id: 'home', reference: 'app@1.0.0/main', pattern: '/',
  children: [{ id: 'note', reference: TEXT, settings: { text, tone: 'muted' }, children: [] }],
});

describe('ensureSettingsDraft', () => {
  useTestDiCleanup(afterEach);

  it('follows the selection across canvases, not the canvas that registered it', () => {
    const testDi = createTestDi();
    const { di } = testDi;
    ensureEditingSession(di);
    const hub = editingSessionHubOf(di)!;
    const first = hub.sessionFor('canvas-1');
    const second = hub.sessionFor('canvas-2');
    first.openPage('home', 'd1', page('first'));
    second.openPage('home', 'd2', page('second'));
    // the first canvas asks first — as the first popover on screen does
    ensureSettingsDraft(di, first);
    const draft = testDi.get(SETTINGS_DRAFT_TOKEN);

    second.selectNode('note');
    expect(draft.snapshot()).toEqual({ text: 'second', tone: 'muted' });
    draft.update({ tone: 'default' });
    expect(second.snapshot().doc!.children[0].settings).toEqual({ text: 'second', tone: 'default' });
    expect(first.snapshot().doc!.children[0].settings, 'the other canvas is untouched').toEqual({ text: 'first', tone: 'muted' });
  });
});
