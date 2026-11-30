import { bindable, settingsOf, z } from '@mosetta/settings';

export interface IHeroBannerSettings {
  readonly eyebrow: string;
  readonly title: string;
  readonly subtitle: string;
  readonly ctaLabel: string;
  readonly ctaHref: string;
  readonly accentColor: string;
}

export const settings = settingsOf<IHeroBannerSettings>()(z.object({
  eyebrow: bindable(z.string().describe('Short label shown above the headline')),
  title: bindable(z.string().min(1).describe('Primary hero headline')),
  subtitle: bindable(z.string().describe('Supporting description below the headline')),
  ctaLabel: bindable(z.string().describe('Call-to-action button label')),
  ctaHref: z.string().min(1).describe('Destination URL or path for the CTA button'),
  accentColor: z.string().min(1).describe('Accent theme color (hex or CSS color value)'),
}).describe('Storefront hero banner with configurable accent theme color and CTA'));
