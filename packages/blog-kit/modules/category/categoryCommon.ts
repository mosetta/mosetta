import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ICategorySettings {
  readonly label: string;
  /** the key the articles name in their meta; empty — every article */
  readonly key: string;
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

export const CATEGORY_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Category' },
];

/** the query parameter an article list filters by */
export const CATEGORY_PARAM = 'category';
