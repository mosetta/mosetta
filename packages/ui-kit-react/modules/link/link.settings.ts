// What a link's node keeps — checked against ILinkSettings; the build puts it into the block's
// catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { LINK_PARTS } from './linkCommon';
import type { ILinkSettings } from './linkCommon';

export const settings = settingsOf<ILinkSettings>()(z.object({
  text: bindable(z.string().describe('the link\'s words, plain text')),
  href: z.string().describe('where it leads: a path of this site ("/blog" — in the reader\'s language, so "/ru/blog" on a Russian page), a full address ("https://example.com", "mailto:hi@example.com") or a part of the page ("#prices"); empty — words that look like a link and lead nowhere'),
  newTab: z.boolean().describe('true — opens in a new browser tab (for addresses outside the site)'),
  language: z.string().optional().describe('for a path of this site: the code of one of the site\'s languages the page should open in ("ru", "de"); empty or left out — the reader\'s language'),
  currentWhen: z.enum(['exact', 'prefix', 'never'])
    .describe('when the link marks itself current — styled by the "current" state of its styles, like a menu\'s active item: exact — on its own address only; prefix — on its address and every address under it ("/blog" on "/blog/a-post"); never'),
  styles: styles(LINK_PARTS).optional(),
}).describe('A link: a few words that lead to another page or address'));
