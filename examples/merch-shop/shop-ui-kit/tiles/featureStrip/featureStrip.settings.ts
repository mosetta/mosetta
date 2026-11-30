import { bindable, settingsOf, z } from '@mosetta/settings';

export interface IFeatureStripSettings {
  readonly item1Title: string;
  readonly item1Body: string;
  readonly item2Title: string;
  readonly item2Body: string;
  readonly item3Title: string;
  readonly item3Body: string;
}

export const settings = settingsOf<IFeatureStripSettings>()(z.object({
  item1Title: bindable(z.string().min(1).describe('Title of the first highlight card')),
  item1Body: bindable(z.string().describe('Body text of the first highlight card')),
  item2Title: bindable(z.string().min(1).describe('Title of the second highlight card')),
  item2Body: bindable(z.string().describe('Body text of the second highlight card')),
  item3Title: bindable(z.string().min(1).describe('Title of the third highlight card')),
  item3Body: bindable(z.string().describe('Body text of the third highlight card')),
}).describe('Three-column highlight strip showcasing key storefront or product benefits'));
