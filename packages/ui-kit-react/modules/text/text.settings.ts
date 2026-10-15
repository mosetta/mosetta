// What a text's node keeps — checked against ITextSettings; the build puts it into the block's
// catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { TEXT_PARTS } from './textCommon';
import type { ITextSettings } from './textCommon';

export const settings = settingsOf<ITextSettings>()(z.object({
  text: bindable(z.string().describe('the paragraph\'s words, with inline marks: **bold**, *italic*, `code`, [link](url)')),
  tone: z.enum(['default', 'muted', 'destructive']).describe('default — ordinary text; muted — quieter, for hints and captions; destructive — the colour of a warning'),
  size: z.enum(['sm', 'default', 'lg']).describe('sm — small, default — normal, lg — large (a lead paragraph)'),
  styles: styles(TEXT_PARTS).optional(),
}).describe('A text: one paragraph of words'));
