import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { DIAGRAM_PARTS } from './diagramCommon';
import type { IDiagramSettings } from './diagramCommon';

export const settings = settingsOf<IDiagramSettings>()(z.object({
  src: z.string().describe('image URL for the architecture infographic'),
  alt: bindable(z.string().describe('accessible description of the diagram')),
  title: bindable(z.string().describe('short heading in the diagram bar')),
  caption: bindable(z.string().describe('explanatory caption shown below the diagram')),
  badge: z.string().describe('small badge such as architecture or package address'),
  styles: styles(DIAGRAM_PARTS).optional(),
}).describe('Architecture infographic figure with header badge, caption, and click-to-zoom Lightbox'));
