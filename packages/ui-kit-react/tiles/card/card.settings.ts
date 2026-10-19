// What a card's node keeps — checked against ICardSettings; the build puts it into the block's
// catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { CARD_PARTS } from './cardCommon';
import type { ICardSettings } from './cardCommon';

export const settings = settingsOf<ICardSettings>()(z.object({
  title: bindable(z.string().describe('the card\'s title, plain text; empty — no title')),
  description: bindable(z.string().describe('a line under the title, plain text; empty — none (with no title either, the card has no header)')),
  styles: styles(CARD_PARTS).optional(),
}).describe('A card: a framed box with a title and a description over its child blocks (the default slot), and an optional row of child blocks at the bottom (the "footer" slot, e.g. buttons)'));
