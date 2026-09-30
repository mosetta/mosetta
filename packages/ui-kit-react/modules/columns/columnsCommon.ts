import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IColumnsSettings {
  /** the columns' widths, as css grid tracks: `1fr 1fr`, `2fr 1fr`, `320px 1fr` */
  readonly template: string;
  readonly gap: string;
  readonly align: 'start' | 'center' | 'end' | 'stretch';
  /** on a narrow screen the columns stand one under another */
  readonly stackOnMobile: boolean;
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

export const COLUMNS_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Columns' },
];

/** a template of plain tracks only: numbers, units, fr, auto, minmax(), repeat() */
export const cleanTemplate = (value: string): string => (/^[0-9a-z.%(), -]{1,80}$/i.test(value.trim()) ? value.trim() : '1fr 1fr');
export const cleanLength = (value: string): string => (/^[0-9.]{1,6}(px|rem|em|%)?$/.test(value.trim()) ? value.trim() : '32px');
