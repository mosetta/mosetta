// Shared types and parser for the `@mosetta/docs/steps` vertical timeline tile.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IStepItem {
  readonly title: string;
  readonly body: string;
}

export interface IStepsSettings {
  readonly itemsJson: string;
  readonly styles?: TStyles;
}

export const STEPS_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Steps list' },
];

export const STEPS_DEFAULTS: IStepsSettings = {
  itemsJson: JSON.stringify([
    { title: 'Scaffold a project', body: 'Run `npm create mosetta@latest my-site`.' },
    { title: 'Start the local dev server', body: 'Run `npx mosetta dev` for ~15 ms live rebuilds.' },
  ]),
};

export class StepsCodec {
  static parse(raw: unknown): readonly IStepItem[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is IStepItem => (
        Boolean(item) && typeof item === 'object' && typeof (item as IStepItem).title === 'string'
      ));
    } catch {
      // fallback: malformed JSON returns empty step list safely
      return [];
    }
  }
}
