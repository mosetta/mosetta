// What a list's node keeps — checked against IListSettings; the build puts it into the block's
// catalog entry.
import { settingsOf, styles, z } from '@mosetta/settings';
import { LIST_PARTS } from './listCommon';
import type { IListSettings } from './listCommon';

export const settings = settingsOf<IListSettings>()(z.object({
  ordered: z.boolean().describe('true — numbered (1, 2, 3 — for steps); false — bullets'),
  styles: styles(LIST_PARTS).optional(),
}).describe('A list: its child blocks are its items — List item blocks, a line each'));
