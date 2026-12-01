import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { HOME_HERO_PARTS } from './homeHeroCommon';
import type { IHomeHeroSettings } from './homeHeroCommon';

export const settings = settingsOf<IHomeHeroSettings>()(z.object({
  badge: bindable(z.string().describe('top pill badge text')),
  title: bindable(z.string().describe('hero display headline')),
  subtitle: bindable(z.string().describe('concise hero description')),
  primaryLabel: bindable(z.string().describe('primary CTA button label')),
  primaryHref: z.string().describe('primary CTA destination URL'),
  secondaryLabel: bindable(z.string().describe('secondary CTA button label')),
  secondaryHref: z.string().describe('secondary CTA destination URL'),
  command: z.string().describe('copyable quickstart command shown in a pill'),
  imageSrc: z.string().describe('hero mosaic illustration URL'),
  imageAlt: bindable(z.string().describe('alt text for hero illustration')),
  styles: styles(HOME_HERO_PARTS).optional(),
}).describe('Fumadocs-style homepage hero with ambient glow, quickstart command copy pill, and illustration'));
