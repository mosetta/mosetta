import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface IButtonSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly text: string;
  /** navigation is the ONLY behavior in v0 — no events/bindings */
  readonly href: string;
  readonly variant: 'default' | 'secondary' | 'destructive' | 'outline' | 'ghost' | 'link';
  readonly size: 'default' | 'sm' | 'lg';
}

/** the elements of the block its users may restyle */
export const BUTTON_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Button' },
];
