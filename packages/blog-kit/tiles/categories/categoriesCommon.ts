import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ICategoriesSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

export const CATEGORIES_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'List' },
];

/** the block the list is made of — one per category */
export const CATEGORY_REFERENCE = '_ns_mosetta-blog_t_component_n_category_v_0_0_1';
