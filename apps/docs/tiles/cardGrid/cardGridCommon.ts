// Shared types and parser for the `@mosetta/docs/cardGrid` Fumadocs navigation card grid tile.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ICardItem {
  readonly title: string;
  readonly href: string;
  readonly icon: string;
  readonly description: string;
  readonly badge?: string;
}

export interface ICardGridSettings {
  readonly heading: string;
  readonly columns: number;
  readonly itemsJson: string;
  readonly styles?: TStyles;
}

export const CARD_GRID_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Card grid' },
];

export const CARD_GRID_DEFAULTS: ICardGridSettings = {
  heading: '',
  columns: 3,
  itemsJson: '[]',
};

export class CardGridCodec {
  static parse(raw: unknown): readonly ICardItem[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is ICardItem => (
        Boolean(item) && typeof item === 'object' && typeof (item as ICardItem).title === 'string' && typeof (item as ICardItem).href === 'string'
      ));
    } catch {
      // fallback: invalid JSON returns empty card list without crashing render
      return [];
    }
  }
}
