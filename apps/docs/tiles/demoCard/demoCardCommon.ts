// Shared types and defaults for the interactive docs `demoCard` tile.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export type TDemoAccent = 'indigo' | 'teal' | 'violet' | 'amber';

export interface IDemoCardSettings {
  readonly eyebrow: string;
  readonly headline: string;
  readonly body: string;
  readonly ctaLabel: string;
  readonly accent: TDemoAccent;
  readonly badge: string;
  readonly compact: boolean;
  readonly styles?: TStyles;
}

export const DEMO_CARD_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Demo card' },
];

export const DEMO_CARD_DEFAULTS: IDemoCardSettings = {
  eyebrow: 'LIVE TILE',
  headline: 'Built once, embedded anywhere',
  body: 'This card is a real Mosetta tile rendered natively inside the documentation page with scoped styles and Zod-validated settings.',
  ctaLabel: 'Ping tile',
  accent: 'indigo',
  badge: 'v0.1.2',
  compact: false,
};

export function normalizeDemoAccent(value: unknown): TDemoAccent {
  return value === 'teal' || value === 'violet' || value === 'amber' ? value : 'indigo';
}
