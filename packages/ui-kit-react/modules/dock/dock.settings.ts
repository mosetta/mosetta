// What a dock's node keeps — checked against IDockSettings; the build puts it into the block's
// catalog entry.
import { settingsOf, z } from '@mosetta/settings';
import type { IDockSettings } from './dockCommon';

const panel = z.object({
  id: z.string().describe('the panel\'s own name, unique in the dock, e.g. "pages"; other blocks ask the dock for a panel by it'),
  child: z.string().describe('the id of the dock\'s child block whose content fills this panel'),
  title: z.string().describe('the title on the panel\'s tab, plain text: "Pages"'),
  dock: z.enum(['left', 'right', 'bottom', 'center']).describe('where it stands: center — the main area, left, right or bottom — a side'),
  onDemand: z.boolean().optional().describe('true — not opened on a first visit: the panel opens only when something asks for it'),
  tabWith: z.string().optional().describe('the id of another panel: this one becomes a tab behind it, in its group, instead of a split of its own'),
});

export const settings = settingsOf<IDockSettings>()(z.object({
  storageKey: z.string()
    .describe('the name of the address-bar query parameter that keeps the reader\'s arrangement of the panels (moved, resized, closed), e.g. "workbench"; two docks on one page need different names'),
  panels: z.array(panel).describe('the panels the dock opens on a first visit, in order, each filled by one of its child blocks; the first "center" panel anchors the layout'),
  emptyChild: z.string().optional().describe('the id of the dock\'s child block shown when the last tab is closed, and inside every new blank tab'),
  tabActionsChild: z.string().optional().describe('the id of the dock\'s child block shown at the right end of every row of tabs, e.g. a "new tab" button'),
}).describe('A dock: a workspace of tabbed panels the reader can drag, resize and close; its child blocks fill the panels, which the settings pair with tabs (the children take no slots)'));
