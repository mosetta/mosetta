// What a section's node keeps — checked against ISectionSettings; the build puts it into the
// block's catalog entry.
import { settingsOf, styles, z } from '@mosetta/settings';
import { SECTION_PARTS } from './sectionCommon';
import type { ISectionSettings } from './sectionCommon';

export const settings = settingsOf<ISectionSettings>()(z.object({
  styles: styles(SECTION_PARTS).optional(),
}).describe('A section: a band across the whole width of the page — its background and height styled as "root" — with its child blocks in a centred content column (styled as "inner"); a page is a stack of sections'));
