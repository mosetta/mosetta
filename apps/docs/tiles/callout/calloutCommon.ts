import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export type TCalloutTone = 'why' | 'tip' | 'note' | 'warning';

export interface ICalloutSettings {
  /** semantic tone: why (optimal path insight), tip, note, or warning */
  readonly tone: TCalloutTone;
  /** short heading at the top of the callout */
  readonly title: string;
  /** body copy in the tile kit's inline grammar */
  readonly text: string;
  /** per-part style overrides edited with the styler */
  readonly styles?: TStyles;
}

export const CALLOUT_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Callout box' },
];

export const CALLOUT_LABELS: Record<TCalloutTone, string> = {
  why: 'Why this matters',
  tip: 'Tip',
  note: 'Note',
  warning: 'Trade-off',
};
