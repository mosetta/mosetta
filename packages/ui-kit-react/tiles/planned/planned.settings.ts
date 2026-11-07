// What a planned part's node keeps — checked against IPlannedSettings; the build puts it into the
// block's catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { PLANNED_PARTS } from './plannedCommon';
import type { IPlannedSettings } from './plannedCommon';

export const settings = settingsOf<IPlannedSettings>()(z.object({
  title: bindable(z.string().describe('what will be here, a few words: "Shopping cart"')),
  note: z.string().describe('what it waits for, for the site\'s editors only — visitors never see it: "needs a payment provider connected"'),
  size: z.enum(['section', 'page']).describe('"section" — a part of a page; "page" — stands for a whole page still to be built'),
  styles: styles(PLANNED_PARTS).optional(),
}).describe('A part of the site planned for later: in the editor and previews a construction-tape box saying what will be here and what it waits for; visitors see a quiet "coming soon" with its title'));
