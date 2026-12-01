// Settings schema for the decentralized multi-host `demoMosaic` tile.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { DEMO_MOSAIC_PARTS } from './demoMosaicCommon';
import type { IDemoMosaicSettings } from './demoMosaicCommon';

export const settings = settingsOf<IDemoMosaicSettings>()(z.object({
  title: bindable(z.string().describe('heading above the multi-host composition diagram')),
  hostAUrl: z.string().describe('first external tile host CDN URL'),
  hostBUrl: z.string().describe('second external tile host CDN URL'),
  showReferences: z.boolean().describe('show full _ns_<brand>_t_component_n_<name>_v_<version> IDs'),
  styles: styles(DEMO_MOSAIC_PARTS).optional(),
}).describe('Interactive multi-host mosaic demo illustrating independent palette origins and version pinning'));
