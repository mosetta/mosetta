// What a quote's node keeps — checked against IQuoteSettings; the build puts it into the block's
// catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { QUOTE_PARTS } from './quoteCommon';
import type { IQuoteSettings } from './quoteCommon';

export const settings = settingsOf<IQuoteSettings>()(z.object({
  cite: bindable(z.string().describe('who is quoted, plain text, shown under the quotation: "Ada Lovelace"; empty — no attribution line')),
  styles: styles(QUOTE_PARTS).optional(),
}).describe('A quote: its child blocks (usually Text) are the quoted words, with an optional attribution line'));
