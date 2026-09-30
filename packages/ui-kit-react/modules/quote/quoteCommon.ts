import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface IQuoteSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  /** who is quoted — an empty string means no attribution line */
  readonly cite: string;
}

/** the elements of the block its users may restyle */
export const QUOTE_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Quote' },
];
