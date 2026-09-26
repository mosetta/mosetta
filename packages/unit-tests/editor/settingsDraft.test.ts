// The settings draft belongs to the workbench: whichever canvas registered it first, it reads and
// writes the node picked last — in whichever canvas. (A duplicate opens a second canvas; the
// draft used to stay bound to the first one.)
import { describe, expect, it } from 'vitest';
import { DiContainer } from '../../di/src/di';
import { ensureEditingSession, editingSessionHubOf } from '../../content/src/editing';
import type { IPageDoc } from '../../content/src/model';
import { ensureSettingsDraft } from '../../editor/modules/content/settingsDraft';
import { SETTINGS_DRAFT_TOKEN } from '../../react/src/hooks/useSettingsDraft';

const TEXT = '_ns_distrojs-ui_t_component_n_text_v_0_0_1';
const page = (text: string): IPageDoc => ({
  id: 'home', reference: '_ns_app_t_component_n_main_v_1', pattern: '/',
  children: [{ id: 'note', reference: TEXT, settings: { text, tone: 'muted' }, children: [] }],
});

describe('ensureSettingsDraft', () => {
  it('follows the selection across canvases, not the canvas that registered it', () => {
    const di = new DiContainer();
    ensureEditingSession(di);
    const hub = editingSessionHubOf(di)!;
    const first = hub.sessionFor('canvas-1');
    const second = hub.sessionFor('canvas-2');
    first.openPage('home', 'd1', page('first'));
    second.openPage('home', 'd2', page('second'));
    // the first canvas asks first — as the first popover on screen does
    ensureSettingsDraft(di, first);
    const draft = di.getByToken(SETTINGS_DRAFT_TOKEN);

    second.selectNode('note');
    expect(draft.snapshot()).toEqual({ text: 'second', tone: 'muted' });
    draft.update({ tone: 'default' });
    expect(second.snapshot().doc!.children[0].settings).toEqual({ text: 'second', tone: 'default' });
    expect(first.snapshot().doc!.children[0].settings, 'the other canvas is untouched').toEqual({ text: 'first', tone: 'muted' });
  });
});
