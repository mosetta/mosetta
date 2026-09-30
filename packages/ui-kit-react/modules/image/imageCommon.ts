import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface IImageSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly src: string;
  readonly alt: string;
  readonly rounded: boolean;
}

/** the elements of the block its users may restyle */
export const IMAGE_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Image' },
];
