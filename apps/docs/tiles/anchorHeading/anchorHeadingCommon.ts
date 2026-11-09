import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

/** the kind of part a heading opens, shown as a badge before its words */
export type TAnchorHeadingBadge = 'none' | 'howto' | 'example' | 'pitfall';

export interface IAnchorHeadingSettings {
  /** the heading's words, with the inline marks of a text */
  readonly text: string;
  readonly level: 1 | 2 | 3 | 4;
  /** the id a link lands on (`#anchor`); empty — none */
  readonly anchor: string;
  readonly badge: TAnchorHeadingBadge;
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

/** the elements of the block its users may restyle */
export const ANCHOR_HEADING_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Heading' },
];

/** an anchor the page may carry: letters, digits, dashes, dots and underscores, a letter or digit first */
export const ANCHOR_RE = /^[A-Za-z0-9][\w.-]{0,127}$/;

/** the words a badge shows */
export const BADGE_WORDS: Readonly<Record<Exclude<TAnchorHeadingBadge, 'none'>, string>> = {
  howto: 'How to',
  example: 'Example',
  pitfall: 'Pitfall',
};
