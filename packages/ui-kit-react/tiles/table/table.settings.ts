// What a table's node keeps — checked against ITableSettings; the build puts it into the block's
// catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { TABLE_PARTS } from './tableCommon';
import type { ITableSettings } from './tableCommon';

export const settings = settingsOf<ITableSettings>()(z.object({
  text: bindable(z.string()
    .describe('the whole table as text: a row per line, cells split by "|" (write "\\|" for a "|" inside a cell); each cell takes the inline marks **bold**, *italic*, `code`, [link](url). Example: "Drink | Price\\nTea | 3 €\\nCoffee | 4 €"')),
  header: z.boolean().describe('true — the first row names the columns (a header row)'),
  styles: styles(TABLE_PARTS).optional(),
}).describe('A table: rows of cells written as one text; on a narrow screen it scrolls sideways'));
