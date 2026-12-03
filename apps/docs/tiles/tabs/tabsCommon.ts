// Shared types and parser for the `@mosetta/docs/tabs` command/code switcher tile.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ITabEntry {
  readonly label: string;
  readonly language: string;
  readonly code: string;
}

export interface ITabsSettings {
  readonly itemsJson: string;
  readonly styles?: TStyles;
}

export const TABS_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Code tabs' },
];

export const TABS_DEFAULTS: ITabsSettings = {
  itemsJson: JSON.stringify([
    { label: 'npm', language: 'bash', code: 'npm create mosetta@latest my-site' },
    { label: 'pnpm', language: 'bash', code: 'pnpm create mosetta@latest my-site' },
  ]),
};

export class TabsCodec {
  static parse(raw: unknown): readonly ITabEntry[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is ITabEntry => (
        Boolean(item) && typeof item === 'object' && typeof (item as ITabEntry).label === 'string' && typeof (item as ITabEntry).code === 'string'
      ));
    } catch {
      // fallback: malformed JSON yields empty tabs without breaking page render
      return [];
    }
  }
}
