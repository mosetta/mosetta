// What a heading's node keeps — checked against IHeadingSettings; the build puts it into the
// block's catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { HEADING_PARTS } from './headingCommon';
import type { IHeadingSettings } from './headingCommon';

export const settings = settingsOf<IHeadingSettings>()(z.object({
  text: bindable(z.string().describe('the heading\'s words, with the inline marks of a text: **bold**, *italic*, `code`, [link](url)')),
  level: z.literal([1, 2, 3, 4]).describe('1 — the page\'s title (one per page), 2 — a section, 3 and 4 — smaller parts'),
  styles: styles(HEADING_PARTS).optional(),
}).describe('A heading: one line of words at one of four levels'));
