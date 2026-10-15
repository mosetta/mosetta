// What a theme switch's node keeps — checked against IThemeSwitchSettings; the build puts it into
// the block's catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { THEME_SWITCH_PARTS } from './themeSwitchCommon';
import type { IThemeSwitchSettings } from './themeSwitchCommon';

export const settings = settingsOf<IThemeSwitchSettings>()(z.object({
  look: z.enum(['buttons', 'toggle']).describe('buttons — a button per theme, in a row; toggle — one button that moves to the next theme'),
  showSystem: z.boolean().describe('true — also offer "as the system" (forget the reader\'s pick and follow the system\'s light or dark); shown only where the theme follows the system'),
  systemLabel: bindable(z.string().describe('the words on the "as the system" button, plain text: "System"')),
  styles: styles(THEME_SWITCH_PARTS).optional(),
}).describe('A theme switch: lets the reader pick the theme of the Theme block around it; outside a theme it shows nothing'));
