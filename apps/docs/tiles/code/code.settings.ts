import { settingsOf, styles, z } from '@mosetta/settings';
import { CODE_PARTS } from './codeCommon';
import type { ICodeSettings } from './codeCommon';

export const settings = settingsOf<ICodeSettings>()(z.object({
  code: z.string().describe('the code, as it is shown: its lines and indentation kept, nothing in it read as marks'),
  language: z.string().regex(/^$|^[\w+#.-]{1,24}$/).describe('what the code is written in, shown above it: "ts", "tsx", "bash", "json"; empty — nothing shown'),
  title: z.string().optional().describe('optional filename or tab title shown in the header bar'),
  styles: styles(CODE_PARTS).optional(),
}).describe('A syntax-highlighted code block with optional filename header and copy button'));
