// Shared types and defaults for the stateful docs `demoCounter` micro-frontend tile.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IDemoCounterSettings {
  readonly title: string;
  readonly initialCount: number;
  readonly step: number;
  readonly unit: string;
  readonly styles?: TStyles;
}

export const DEMO_COUNTER_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Demo counter' },
];

export const DEMO_COUNTER_DEFAULTS: IDemoCounterSettings = {
  title: 'Autonomous Stateful Micro-Frontend',
  initialCount: 3,
  step: 1,
  unit: 'revisions',
};
