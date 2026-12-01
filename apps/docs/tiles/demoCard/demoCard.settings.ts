// Settings schema for the interactive docs `demoCard` tile.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { DEMO_CARD_PARTS } from './demoCardCommon';
import type { IDemoCardSettings } from './demoCardCommon';

export const settings = settingsOf<IDemoCardSettings>()(z.object({
  eyebrow: bindable(z.string().describe('uppercase kicker above the headline')),
  headline: bindable(z.string().describe('card title')),
  body: bindable(z.string().describe('short body copy')),
  ctaLabel: bindable(z.string().describe('interactive button label')),
  accent: z.enum(['indigo', 'teal', 'violet', 'amber']).describe('visual accent color'),
  badge: z.string().describe('version or status pill'),
  compact: z.boolean().describe('tighten padding for compact layouts'),
  styles: styles(DEMO_CARD_PARTS).optional(),
}).describe('Interactive UI card tile demonstrating Zod settings, scoped styles, and live prop updates'));
