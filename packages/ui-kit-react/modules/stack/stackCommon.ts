import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface IStackSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly direction: 'vertical' | 'horizontal';
  readonly gap: 'none' | 'sm' | 'md' | 'lg';
  readonly align: 'start' | 'center' | 'end' | 'stretch';
}

/** the elements of the block its users may restyle */
export const STACK_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Stack' },
];
