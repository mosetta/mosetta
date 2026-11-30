import { bindable, settingsOf, z } from '@mosetta/settings';

export interface IShopHeaderSettings {
  readonly brandTitle: string;
  readonly tagline: string;
  readonly homeLabel: string;
  readonly catalogLabel: string;
  readonly checkoutLabel: string;
  readonly cartStorageKey: string;
  readonly cartEventName: string;
}

export const settings = settingsOf<IShopHeaderSettings>()(z.object({
  brandTitle: bindable(z.string().min(1).describe('Storefront brand title')),
  tagline: bindable(z.string().describe('Short tagline next to the brand title')),
  homeLabel: z.string().min(1).describe('Navigation label for the home route (/)'),
  catalogLabel: z.string().min(1).describe('Navigation label for the catalog route (/catalog)'),
  checkoutLabel: z.string().min(1).describe('Navigation label for the checkout route (/checkout)'),
  cartStorageKey: z.string().min(1).describe('localStorage key shared with catalog and checkout tiles'),
  cartEventName: z.string().min(1).describe('Window CustomEvent name dispatched when the cart changes'),
}).describe('Storefront navigation header with live cart item count badge'));
