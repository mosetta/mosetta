import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ISectionSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

/** the band (full width: its background, its height) and the content column inside it */
export const SECTION_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Band' },
  { name: 'inner', label: 'Content' },
];
