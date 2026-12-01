import { settingsOf, styles, z } from '@mosetta/settings';
import { STEPS_PARTS } from './stepsCommon';
import type { IStepsSettings } from './stepsCommon';

export const settings = settingsOf<IStepsSettings>()(z.object({
  itemsJson: z.string().describe('JSON array of { title, body } step objects'),
  styles: styles(STEPS_PARTS).optional(),
}).describe('Numbered vertical steps list with Fumadocs guide line'));
