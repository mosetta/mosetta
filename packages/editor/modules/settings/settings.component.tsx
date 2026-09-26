// Smart widget: the SETTINGS panel — a dock host for the selected node's settings, for a workbench
// that still docks one. Everything it shows is the shared NodeSettings (the canvas popover shows
// the same thing beside the block); while a panel is mounted, the canvas leaves the forms to it.
import { useEffect } from 'react';
import { defineComponentModule, useDi } from '@distrojs/react';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { useSelectionEditingSession } from '../content/useEditingSession';
import { ensureSettingsPanels, NodeSettings } from '../content/nodeSettings';
import { TooltipHost } from '../content/tooltips';

function Settings() {
  // anchored to the last SELECTION, not to the active canvas: hovering another canvas switches
  // the active session (focus follows the pointer), and this panel must keep showing the element
  // the user actually picked until they pick another — in whichever canvas that happens
  const { session, state } = useSelectionEditingSession();
  const panels = ensureSettingsPanels(useDi(DI_CONTAINER_TOKEN));
  useEffect(() => panels.mount(), [panels]);
  return (
    <TooltipHost>
      <NodeSettings session={session}
                    state={state} />
    </TooltipHost>
  );
}

export default defineComponentModule({
  Component: Settings,
  defaultSettings() {
    return {};
  },
});
