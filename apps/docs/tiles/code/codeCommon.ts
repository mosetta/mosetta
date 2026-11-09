import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ICodeSettings {
  /** the code, as it is shown: its lines and indentation kept */
  readonly code: string;
  /** what the code is written in, shown above it ("ts", "bash"); empty — nothing shown */
  readonly language: string;
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

/** the elements of the block its users may restyle */
export const CODE_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Code block' },
];

/** a language label the block shows: short, plain */
export const languageLabel = (language: unknown): string => (typeof language === 'string' && /^[\w+#.-]{1,24}$/.test(language) ? language : '');
