// Settings schema for the docs `liveExample` workbench tile.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { LIVE_EXAMPLE_PARTS } from './liveExampleCommon';
import type { ILiveExampleSettings } from './liveExampleCommon';

export const settings = settingsOf<ILiveExampleSettings>()(z.object({
  title: bindable(z.string().describe('title displayed in the live preview header')),
  caption: bindable(z.string().describe('optional short explanation under the header')),
  tileAddress: z.string().describe('human-readable tile address such as @mosetta/docs/demoCard or @mosetta/ui-kit-react/button'),
  targetReference: z.string().describe('full Mosetta tile reference used for live client-side prop re-rendering'),
  initialPropsJson: z.string().describe('JSON object of initial props passed to the previewed tile'),
  code: z.string().describe('optional custom code snippet; falls back to live blueprint JSON when empty'),
  styles: styles(LIVE_EXAMPLE_PARTS).optional(),
}).describe('Interactive live tile preview workbench with Preview, Live Props, and Code tabs'));
