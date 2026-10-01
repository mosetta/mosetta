import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IThemeSwitchSettings {
  /** a row of the themes to pick from, or one button that moves to the next theme */
  readonly look: 'buttons' | 'toggle';
  /** offer "as the system" — the reader's pick forgotten (only where the theme follows the system) */
  readonly showSystem: boolean;
  readonly systemLabel: string;
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

/** the elements of the block its users may restyle */
export const THEME_SWITCH_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Switch' },
  { name: 'option', label: 'Option' },
];
