import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface ITextSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly text: string;
  readonly tone: 'default' | 'muted' | 'destructive';
  readonly size: 'sm' | 'default' | 'lg';
}

/** the elements of the block its users may restyle */
export const TEXT_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Text' },
];
