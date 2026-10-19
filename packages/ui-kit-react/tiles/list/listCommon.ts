import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface IListSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly ordered: boolean;
}

/** the elements of the block its users may restyle */
export const LIST_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'List' },
];
