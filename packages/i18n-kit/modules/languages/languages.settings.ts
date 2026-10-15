// What a languages list's node keeps — checked against ILanguagesSettings; the build puts it into
// the block's catalog entry.
import { settingsOf, styles, z } from '@mosetta/settings';
import { LANGUAGES_PARTS } from './languagesCommon';
import type { ILanguagesSettings } from './languagesCommon';

export const settings = settingsOf<ILanguagesSettings>()(z.object({
  names: z.enum(['english', 'native', 'reader']).describe('how each language is named: english — in English ("Spanish, German"), native — in itself ("Español, Deutsch"), reader — in the language being read'),
  separator: z.string().describe('plain text between two names (", ", " | ", " · "); "" — nothing'),
  styles: styles(LANGUAGES_PARTS).optional(),
}).describe('Links to this same page in every language of the project ("English, Español, Deutsch"), the one being read marked current — a header\'s or footer\'s language switch; the languages come from the project\'s settings, the block takes no children'));
