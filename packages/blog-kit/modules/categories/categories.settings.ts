// What a categories list's node keeps — checked against ICategoriesSettings; the build puts it
// into the block's catalog entry.
import { settingsOf, styles, z } from '@mosetta/settings';
import { CATEGORIES_PARTS } from './categoriesCommon';
import type { ICategoriesSettings } from './categoriesCommon';

export const settings = settingsOf<ICategoriesSettings>()(z.object({
  styles: styles(CATEGORIES_PARTS).optional(),
}).describe('A row of category links that narrow an article list on the same page: its children are Category blocks, one per category — as a rule one with an empty key first, for every article'));
