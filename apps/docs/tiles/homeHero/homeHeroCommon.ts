// Shared types and defaults for the Fumadocs-style `@mosetta/docs/homeHero` tile.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IHomeHeroSettings {
  readonly badge: string;
  readonly title: string;
  readonly subtitle: string;
  readonly primaryLabel: string;
  readonly primaryHref: string;
  readonly secondaryLabel: string;
  readonly secondaryHref: string;
  readonly command: string;
  readonly imageSrc: string;
  readonly imageAlt: string;
  readonly styles?: TStyles;
}

export const HOME_HERO_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Hero frame' },
];

export const HOME_HERO_DEFAULTS: IHomeHeroSettings = {
  badge: 'v0.1.2 · Open Protocol · MIT',
  title: 'Build frontends out of autonomous tiles',
  subtitle: 'An open protocol for granular, integration-ready micro-frontends — versioned UI, Zod settings, edge SSR, per-site SQLite, visual editor, and native MCP.',
  primaryLabel: 'Quick Start',
  primaryHref: '/quick-start',
  secondaryLabel: 'Architecture',
  secondaryHref: '/how-it-works',
  command: 'npm create mosetta@latest my-site',
  imageSrc: '',
  imageAlt: 'Mosetta modular tile mosaic architecture',
};
