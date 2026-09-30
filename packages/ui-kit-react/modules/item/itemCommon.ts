import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface IItemSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly text: string;
}

/** the elements of the block its users may restyle */
export const ITEM_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Item' },
];
