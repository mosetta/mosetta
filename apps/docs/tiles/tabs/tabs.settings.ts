import { settingsOf, styles, z } from '@mosetta/settings';
import { TABS_PARTS } from './tabsCommon';
import type { ITabsSettings } from './tabsCommon';

export const settings = settingsOf<ITabsSettings>()(z.object({
  itemsJson: z.string().describe('JSON array of { label, language, code } tab items'),
  styles: styles(TABS_PARTS).optional(),
}).describe('Tabbed command and code switcher with syntax highlighting and copy button'));
