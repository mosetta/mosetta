import { bindable, settingsOf, z } from '@mosetta/settings';

export interface ICatalogSettings {
  readonly heading: string;
  readonly subheading: string;
  readonly currency: string;
  readonly productsJson: string;
}

export const settings = settingsOf<ICatalogSettings>()(z.object({
  heading: bindable(z.string().min(1).describe('Catalog section heading')),
  subheading: bindable(z.string().describe('Short subtitle shown beneath the catalog heading')),
  currency: z.string().min(1).max(8).describe('Three-letter currency code (for example USD or EUR)'),
  productsJson: z.string().describe('Optional JSON array of products overriding the default merch catalog'),
}).describe('Interactive merch product catalog with category filters, search, and live cart sync'));
