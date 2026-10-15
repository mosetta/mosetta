// What an outlet's node keeps: nothing — the build puts the empty schema into the block's catalog
// entry, so settings written to it are refused.
import { settingsOf, z } from '@mosetta/settings';

export const settings = settingsOf<Record<string, never>>()(z.object({})
  .describe('An outlet: in a prefab (a frame several pages share), the place where the page\'s own blocks go; it has no settings, and in the prefab no children'));
