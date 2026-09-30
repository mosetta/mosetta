import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface ICardSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly title: string;
  readonly description: string;
}

/** the elements of the block its users may restyle */
export const CARD_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Card' },
  { name: 'header', label: 'Header' },
  { name: 'title', label: 'Title' },
  { name: 'description', label: 'Description' },
  { name: 'content', label: 'Content' },
  { name: 'footer', label: 'Footer' },
];
