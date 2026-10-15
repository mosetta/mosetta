// What a category link's node keeps — checked against ICategorySettings; the build puts it into
// the block's catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { CATEGORY_PARTS } from './categoryCommon';
import type { ICategorySettings } from './categoryCommon';

export const settings = settingsOf<ICategorySettings>()(z.object({
  label: bindable(z.string().describe('the link\'s words, plain text ("Grammar", "All articles")')),
  key: z.string().describe('the category key, lowercase, as the articles name it in their page meta\'s category ("grammar"); "" — every article (the "all" link)'),
  styles: styles(CATEGORY_PARTS).optional(),
}).describe('One link of a Categories list: this same page narrowed to one category (?category=<key>), marked current while that category is being read; takes no children'));
