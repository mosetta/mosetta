/**
 * @pitfall Never write `entries`
 *
 * `entries` is read-only: the server fills it from the published pages before every render and
 * replaces whatever the setting holds, so a card written by hand never shows and a card cannot be
 * edited in place. To change a card, change its article page's meta — title, description, image,
 * date, category — and publish the page.
 */

/**
 * @pitfall An empty list
 *
 * With no published page under the folder — or none in the chosen category — a visitor sees
 * nothing at all; only the editor's preview says "No published articles under /blog/ yet". A list
 * that stays empty on a live site usually names the wrong folder: check that the articles'
 * addresses start with `prefix`, slash included, and that they are published — the preview shows
 * published articles only, a draft article appears once it is published.
 */

// What an article list's node keeps — checked against IArticleListSettings; the build puts it into
// the block's catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { ARTICLE_LIST_PARTS } from './articleListCommon';
import type { IArticleListSettings } from './articleListCommon';

const entry = z.object({
  pattern: z.string().describe('the article\'s route ("/blog/my-first-post")'),
  name: z.string().describe('the article page\'s name'),
  title: z.string().describe('the article page\'s title, from its meta'),
  description: z.string().describe('the article page\'s description, from its meta'),
  image: z.string().describe('the cover\'s URL, from the page\'s meta; "" — no cover'),
  date: z.string().describe('the article\'s date, ISO (YYYY-MM-DD), from the page\'s meta; "" — none'),
  category: z.string().optional().describe('the category key the article names in its meta; "" — none'),
  i18n: z.record(
    z.string().describe('a language code of the project ("ru", "pt-BR")'),
    z.object({
      title: z.string().optional().describe('the title in that language'),
      description: z.string().optional().describe('the description in that language'),
    }),
  ).optional().describe('the title and description in the project\'s other languages, by language code'),
}).describe('one card: an article page as its meta describes it');

export const settings = settingsOf<IArticleListSettings>()(z.object({
  prefix: z.string().regex(/^\//).describe('the route folder the articles live under, starting (and usually ending) with "/": "/blog/" lists every published page under it — /blog/my-first-post — but not /blog itself'),
  limit: z.number().int().min(0).describe('at most this many cards, newest first; 0 — every article (the server hands over up to 500)'),
  readMore: bindable(z.string().describe('the words of the link under each card, plain text ("Read more →"); "" — no link (the title and the cover still lead to the article)')),
  showDate: z.boolean().describe('whether each card shows its article\'s date, written out in the reader\'s language'),
  coverBackdrop: z.boolean().describe('true — the cover sits on a blurred copy of itself that fills the card\'s width; false — the cover as it is'),
  filterByCategory: z.boolean().describe('true — when the page\'s address carries ?category=<key> (a Category block\'s link sets it), only that category\'s articles are shown; false — always every article'),
  entries: z.array(entry).readonly().optional().describe('the cards — filled by the server from the published pages\' meta before every render: never write them; a card changes through its article page\'s meta (title, description, image, date, category)'),
  styles: styles(ARTICLE_LIST_PARTS).optional(),
}).describe('A list of article cards — cover, title, date, description and a "read more" link — for the published pages under a route folder, newest first; the cards come from the pages\' meta, the block takes no children'));
