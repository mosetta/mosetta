// What a code block's node keeps — checked against ICodeSettings; the build puts it into the
// block's catalog entry.
import { settingsOf, styles, z } from '@mosetta/settings';
import { CODE_PARTS } from './codeCommon';
import type { ICodeSettings } from './codeCommon';

export const settings = settingsOf<ICodeSettings>()(z.object({
  code: z.string().describe('the code, as it is shown: its lines and indentation kept, nothing in it read as marks'),
  language: z.string().regex(/^$|^[\w+#.-]{1,24}$/).describe('what the code is written in, shown above it: "ts", "tsx", "bash", "json"; empty — nothing shown'),
  styles: styles(CODE_PARTS).optional(),
}).describe('A code block: lines of code as written, in a monospace font, with a button that copies them'));
