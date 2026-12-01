// Settings schema for the stateful docs `demoCounter` tile.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { DEMO_COUNTER_PARTS } from './demoCounterCommon';
import type { IDemoCounterSettings } from './demoCounterCommon';

export const settings = settingsOf<IDemoCounterSettings>()(z.object({
  title: bindable(z.string().describe('title of the stateful counter widget')),
  initialCount: z.number().int().describe('starting counter value'),
  step: z.number().int().min(1).describe('increment/decrement step'),
  unit: bindable(z.string().describe('label shown next to the counter value')),
  styles: styles(DEMO_COUNTER_PARTS).optional(),
}).describe('Stateful micro-frontend tile demonstrating isolated client state and live props'));
