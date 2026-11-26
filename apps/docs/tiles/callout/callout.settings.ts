// Settings schema for the docs callout tile.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { CALLOUT_PARTS } from './calloutCommon';
import type { ICalloutSettings } from './calloutCommon';

export const settings = settingsOf<ICalloutSettings>()(z.object({
  tone: z.enum(['why', 'tip', 'note', 'warning']).describe('visual tone: why, tip, note, or warning'),
  title: bindable(z.string().describe('short title at the top of the callout')),
  text: bindable(z.string().describe('body copy supporting inline marks (**bold**, *italic*, `code`, [links](url))')),
  styles: styles(CALLOUT_PARTS).optional(),
}).describe('A highlighted callout tile for architectural takeaways, tips, notes, and trade-offs'));
