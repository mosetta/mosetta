import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface IHeadingSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly text: string;
  readonly level: 1 | 2 | 3 | 4;
}

/** the elements of the block its users may restyle */
export const HEADING_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Heading' },
];
