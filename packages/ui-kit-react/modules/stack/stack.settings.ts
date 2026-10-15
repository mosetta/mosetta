// What a stack's node keeps — checked against IStackSettings; the build puts it into the block's
// catalog entry.
import { settingsOf, styles, z } from '@mosetta/settings';
import { STACK_PARTS } from './stackCommon';
import type { IStackSettings } from './stackCommon';

export const settings = settingsOf<IStackSettings>()(z.object({
  direction: z.enum(['vertical', 'horizontal']).describe('vertical — the child blocks one under another; horizontal — side by side in a row'),
  gap: z.enum(['none', 'sm', 'md', 'lg']).describe('the space between the child blocks: none, sm — 8px, md — 16px, lg — 24px'),
  align: z.enum(['start', 'center', 'end', 'stretch'])
    .describe('how the child blocks line up across the stack (left to right in a vertical one, top to bottom in a horizontal one): start, center, end, or stretch — each fills the whole width (height)'),
  styles: styles(STACK_PARTS).optional(),
}).describe('A stack: its child blocks in one column or one row, evenly spaced'));
