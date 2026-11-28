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

/**
 * Pure query-parameter helpers shared by the `category` tile and its editor form.
 */
export class CategoryFilter {
  /** Normalizes a user-entered category key to lowercase. */
  static normalizeKey(raw: string): string {
    return raw.toLowerCase();
  }

  /** Whether the route's `?category=` parameter currently selects `key`. */
  static isCurrent(searchCategory: string | undefined, key: string | undefined): boolean {
    return (searchCategory ?? '') === (key ?? '');
  }

  /** Builds the query patch for linking to a category (`null` clears the parameter). */
  static queryPatch(key: string): Record<string, string | null> {
    return { [CATEGORY_PARAM]: key || null };
  }
}
