import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IPlannedSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  /** what will be here: "Shopping cart" */
  readonly title: string;
  /** what it waits for — the site's editors read it, visitors never do: "needs a payment provider" */
  readonly note: string;
  /** a part of a page, or the whole page */
  readonly size: 'section' | 'page';
}

export const PLANNED_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Placeholder' },
];
