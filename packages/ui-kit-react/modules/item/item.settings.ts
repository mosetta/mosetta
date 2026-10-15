// What a list item's node keeps — checked against IItemSettings; the build puts it into the
// block's catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { ITEM_PARTS } from './itemCommon';
import type { IItemSettings } from './itemCommon';

export const settings = settingsOf<IItemSettings>()(z.object({
  text: bindable(z.string().describe('the item\'s words, with the inline marks of a text: **bold**, *italic*, `code`, [link](url)')),
  styles: styles(ITEM_PARTS).optional(),
}).describe('A list item: one line of a list — it belongs inside a List block'));
