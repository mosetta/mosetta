import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ILinkSettings {
  readonly text: string;
  readonly href: string;
  /** open in a new tab */
  readonly newTab: boolean;
  /** an address of this site (`/blog`) keeps the reader's language (`/ru/blog`) */
  readonly keepLanguage: boolean;
  /** the link marks itself current on exactly its page, or on its page and everything under it */
  readonly currentWhen: 'exact' | 'prefix' | 'never';
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

/** the elements of the block its users may restyle */
export const LINK_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Link' },
];

/** a path of this site (not `//host`, not a full address) */
export const isSitePath = (href: string): boolean => href.startsWith('/') && !href.startsWith('//');

/** the path part of a site address, without its query or fragment */
export const pathOf = (href: string): string => href.split(/[?#]/)[0] || '/';
