// What a button's node keeps — checked against IButtonSettings; the build puts it into the
// block's catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { BUTTON_PARTS } from './buttonCommon';
import type { IButtonSettings } from './buttonCommon';

export const settings = settingsOf<IButtonSettings>()(z.object({
  text: bindable(z.string().describe('the words on the button, plain text: "Get started"')),
  href: z.string().describe('where a click leads, taken as written: a path of this site ("/pricing"), a full address ("https://example.com") or a part of the page ("#prices"); empty — a button that leads nowhere'),
  variant: z.enum(['default', 'secondary', 'destructive', 'outline', 'ghost', 'link'])
    .describe('its look: default — filled with the primary colour, for the main action; secondary — a softer fill; destructive — for an action that removes something; outline — a frame without a fill; ghost — no frame until pointed at, for quiet actions; link — reads as a link'),
  size: z.enum(['default', 'sm', 'lg']).describe('sm — small, default — normal, lg — large (a call to action at the top of a page)'),
  styles: styles(BUTTON_PARTS).optional(),
}).describe('A button: a word or two that lead to an address when clicked'));
