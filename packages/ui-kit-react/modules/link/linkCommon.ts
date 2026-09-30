import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ILinkSettings {
  readonly text: string;
  readonly href: string;
  /** open in a new tab */
  readonly newTab: boolean;
  /** the language an address of this site leads to: empty — the reader's (`/blog` → `/ru/blog`) */
  readonly language?: string;
  /** the link marks itself current on exactly its page, or on its page and everything under it */
  readonly currentWhen: 'exact' | 'prefix' | 'never';
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

/** the elements of the block its users may restyle */
export const LINK_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Link' },
];
