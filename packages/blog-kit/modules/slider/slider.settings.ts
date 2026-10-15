// What a slider's node keeps — checked against ISliderSettings; the build puts it into the block's
// catalog entry.
import { settingsOf, z } from '@mosetta/settings';
import type { ISliderSettings } from './sliderCommon';

export const settings = settingsOf<ISliderSettings>()(z.object({
  height: z.number().positive().describe('the strip\'s height in pixels (320); every child, a picture as a rule, is as tall as the strip'),
}).describe('A horizontal strip of its children — image blocks, usually — that scrolls and snaps from one to the next, with no script'));
