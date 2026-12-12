import { describe, expect, it } from 'vitest';
import { defaultThemeSettings } from '@mosetta/core/internal';
import { settings as buttonSettings } from '../tiles/button/button.settings';
import { settings as cardSettings } from '../tiles/card/card.settings';
import { settings as columnsSettings } from '../tiles/columns/columns.settings';
import { settings as dockSettings } from '../tiles/dock/dock.settings';
import { settings as headingSettings } from '../tiles/heading/heading.settings';
import { settings as imageSettings } from '../tiles/image/image.settings';
import { settings as itemSettings } from '../tiles/item/item.settings';
import { settings as linkSettings } from '../tiles/link/link.settings';
import { settings as listSettings } from '../tiles/list/list.settings';
import { settings as outletSettings } from '../tiles/outlet/outlet.settings';
import { settings as plannedSettings } from '../tiles/planned/planned.settings';
import { settings as quoteSettings } from '../tiles/quote/quote.settings';
import { settings as sectionSettings } from '../tiles/section/section.settings';
import { settings as stackSettings } from '../tiles/stack/stack.settings';
import { settings as tableSettings } from '../tiles/table/table.settings';
import { settings as textSettings } from '../tiles/text/text.settings';
import { settings as themeSettings } from '../tiles/theme/theme.settings';
import { settings as themeSwitchSettings } from '../tiles/themeSwitch/themeSwitch.settings';
import { settings as videoSettings } from '../tiles/video/video.settings';

describe('ui-kit-react tile settings schemas', () => {
  it('accepts valid dock settings and rejects invalid dock sides', () => {
    const valid = dockSettings.safeParse({
      storageKey: 'workbench',
      panels: [
        { id: 'main', child: 'c-main', title: 'Main', dock: 'center' },
        { id: 'side', child: 'c-side', title: 'Side', dock: 'left', onDemand: true, tabWith: 'main' },
      ],
      emptyChild: 'c-empty',
      tabActionsChild: 'c-actions',
    });
    expect(valid.success).toBe(true);

    const invalid = dockSettings.safeParse({
      storageKey: 'workbench',
      panels: [{ id: 'main', child: 'c-main', title: 'Main', dock: 'top' }],
    });
    expect(invalid.success).toBe(false);
  });

  it('accepts defaultThemeSettings and rejects invalid theme names or empty theme list', () => {
    expect(themeSettings.safeParse(defaultThemeSettings()).success).toBe(true);
    expect(themeSettings.safeParse({ ...defaultThemeSettings(), themes: [] }).success).toBe(false);
    expect(themeSettings.safeParse({ ...defaultThemeSettings(), storageKey: 'INVALID KEY' }).success).toBe(false);
  });

  it('validates all remaining tile settings schemas against valid and invalid payloads', () => {
    expect(buttonSettings.safeParse({ text: 'Go', href: '/go', variant: 'default', size: 'default' }).success).toBe(true);
    expect(cardSettings.safeParse({ title: 'Card', description: 'Body' }).success).toBe(true);
    expect(columnsSettings.safeParse({ template: '1fr 1fr', gap: '24px', align: 'stretch', stackOnMobile: true }).success).toBe(true);
    expect(columnsSettings.safeParse({ template: '1fr; DROP TABLE', gap: '24px', align: 'stretch', stackOnMobile: true }).success).toBe(false);
    expect(headingSettings.safeParse({ text: 'Title', level: 2 }).success).toBe(true);
    expect(headingSettings.safeParse({ text: 'Title', level: 7 }).success).toBe(false);
    expect(imageSettings.safeParse({ src: '/img.png', alt: 'Alt', rounded: true }).success).toBe(true);
    expect(itemSettings.safeParse({ text: 'Item' }).success).toBe(true);
    expect(linkSettings.safeParse({ text: 'Home', href: '/', newTab: false, language: '', currentWhen: 'exact' }).success).toBe(true);
    expect(listSettings.safeParse({ ordered: false }).success).toBe(true);
    expect(outletSettings.safeParse({}).success).toBe(true);
    expect(plannedSettings.safeParse({ title: 'Cart', note: 'Phase 2', size: 'section' }).success).toBe(true);
    expect(quoteSettings.safeParse({ cite: 'Ada Lovelace' }).success).toBe(true);
    expect(sectionSettings.safeParse({}).success).toBe(true);
    expect(stackSettings.safeParse({ direction: 'vertical', gap: 'md', align: 'stretch' }).success).toBe(true);
    expect(tableSettings.safeParse({ text: 'A | B\n1 | 2', header: true }).success).toBe(true);
    expect(textSettings.safeParse({ text: 'Hello', tone: 'default', size: 'default' }).success).toBe(true);
    expect(themeSwitchSettings.safeParse({ look: 'buttons', showSystem: true, systemLabel: 'System' }).success).toBe(true);
    expect(videoSettings.safeParse({ src: '/v.mp4', poster: '', controls: true, autoplay: false, loop: false, muted: false, rounded: true }).success).toBe(true);
  });
});
