import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { CARD_GRID_PARTS } from './cardGridCommon';
import type { ICardGridSettings } from './cardGridCommon';

export const settings = settingsOf<ICardGridSettings>()(z.object({
  heading: bindable(z.string().describe('optional section heading above the cards')),
  columns: z.number().int().min(1).max(4).describe('desktop column count (1–4)'),
  itemsJson: z.string().describe('JSON array of { title, href, icon, description, badge? } card items'),
  styles: styles(CARD_GRID_PARTS).optional(),
}).describe('Responsive Fumadocs-style icon card grid linking to guides and packages'));
