import { bindable, settingsOf, z } from '@mosetta/settings';

export interface ICartCheckoutSettings {
  readonly heading: string;
  readonly currency: string;
  readonly emptyMessage: string;
  readonly submitLabel: string;
}

export const settings = settingsOf<ICartCheckoutSettings>()(z.object({
  heading: bindable(z.string().min(1).describe('Checkout section heading')),
  currency: z.string().min(1).max(8).describe('Currency code for order totals (for example USD or EUR)'),
  emptyMessage: bindable(z.string().describe('Message displayed when the shopping cart is empty')),
  submitLabel: bindable(z.string().min(1).describe('Label for the order submission button')),
}).describe('Shopping cart review and order checkout backed by SQLite server actions with static SPA fallback'));
