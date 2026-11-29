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

const LANGUAGE_LABEL_RE = /^[\w+#.-]{1,24}$/;

/** Validates and formats the short code-block language badge shown above a sample. */
export class CodeLabelFormatter {
  static format(language: unknown): string {
    return typeof language === 'string' && LANGUAGE_LABEL_RE.test(language) ? language : '';
  }
}

/** @deprecated Use CodeLabelFormatter.format(...) instead. */
export function languageLabel(language: unknown): string {
  return CodeLabelFormatter.format(language);
}
