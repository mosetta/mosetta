// What a columns node keeps — checked against IColumnsSettings; the build puts it into the
// block's catalog entry.
import { settingsOf, styles, z } from '@mosetta/settings';
import { COLUMNS_PARTS } from './columnsCommon';
import type { IColumnsSettings } from './columnsCommon';

export const settings = settingsOf<IColumnsSettings>()(z.object({
  // the forms the component takes (cleanTemplate, cleanLength) — anything else falls back to its default
  template: z.string().regex(/^[0-9a-zA-Z.%(), -]{1,80}$/)
    .describe('the columns\' widths as CSS grid tracks, one per column: "1fr 1fr" — two equal, "2fr 1fr" — a wide one and a narrow one, "320px 1fr", "repeat(3, 1fr)"; each child block takes the next column'),
  gap: z.string().regex(/^[0-9.]{1,6}(px|rem|em|%)?$/).describe('the space between the columns: a number with px, rem, em or %, e.g. "32px", "2rem"'),
  align: z.enum(['start', 'center', 'end', 'stretch'])
    .describe('how columns of different heights line up: start — at the top, center — in the middle, end — at the bottom, stretch — each as tall as the tallest'),
  stackOnMobile: z.boolean().describe('true — on a narrow screen (a phone) the columns stand one under another; false — they stay side by side'),
  styles: styles(COLUMNS_PARTS).optional(),
}).describe('Columns: its child blocks side by side, a column each, as wide as the template says'));
