// Shared types and defaults for the decentralized multi-host `demoMosaic` tile.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IDemoMosaicSettings {
  readonly title: string;
  readonly hostAUrl: string;
  readonly hostBUrl: string;
  readonly showReferences: boolean;
  readonly styles?: TStyles;
}

export const DEMO_MOSAIC_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Demo mosaic' },
];

export const DEMO_MOSAIC_DEFAULTS: IDemoMosaicSettings = {
  title: 'One Page · Two Independent Tile Hosts',
  hostAUrl: 'https://cdn.acme.dev/palettes/ui/',
  hostBUrl: 'https://tiles.billing.internal/v2/',
  showReferences: true,
};
