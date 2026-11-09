// What an anchored heading's node keeps — checked against IAnchorHeadingSettings; the build puts it
// into the block's catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { ANCHOR_HEADING_PARTS } from './anchorHeadingCommon';
import type { IAnchorHeadingSettings } from './anchorHeadingCommon';

export const settings = settingsOf<IAnchorHeadingSettings>()(z.object({
  text: bindable(z.string().describe('the heading\'s words, with the inline marks of a text: **bold**, *italic*, `code`, [link](url)')),
  level: z.literal([1, 2, 3, 4]).describe('1 — the page\'s title (one per page), 2 — a section, 3 and 4 — smaller parts'),
  anchor: z.string().regex(/^$|^[A-Za-z0-9][\w.-]{0,127}$/)
    .describe('where a link lands: a link to "#routing--specificity" (or "/core#routing--specificity" from another page) scrolls to the heading whose anchor is "routing--specificity"; letters, digits, dashes, dots and underscores; empty — no anchor'),
  badge: z.enum(['none', 'howto', 'example', 'pitfall'])
    .describe('a badge before the words, naming the kind of part the heading opens: howto — "How to", example — "Example", pitfall — "Pitfall"; none — no badge'),
  styles: styles(ANCHOR_HEADING_PARTS).optional(),
}).describe('A heading a link can land on: the words at one of four levels, an anchor, and a badge for the kind of part it opens'));
