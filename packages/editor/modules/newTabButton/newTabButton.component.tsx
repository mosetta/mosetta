// The "+" in every tab row: opens a FRESH BLANK tab in that row — the same `empty` slot the
// emptied-out dock shows (one content for both blanknesses: a message and the way to the pages).
// The whole feature is COOPERATION with the hosting dock — the row handle is optional, and
// without one the button simply is not there.
import { defineComponentModule } from '@distrojs/react';
import { useDiOptional } from '@distrojs/react';
import { DOCK_TAB_ROW_TOKEN } from '@distrojs/ui';
import '../content/workbenchScale.css';
import './newTabButton.css';
import { TooltipHost } from '../content/tooltips';

function NewTabButton() {
  const row = useDiOptional(DOCK_TAB_ROW_TOKEN);
  if (!row) return null; // no cooperating dock row — no tab to offer

  return (
    <TooltipHost>
      <button type="button"
              className="new-tab-button"
              data-test-id="new-tab-button"
              data-tooltip="Open a new empty tab in this row"
              aria-label="New tab"
              onClick={() => row.openEmpty()}>
        +
      </button>
    </TooltipHost>
  );
}

export default defineComponentModule({
  Component: NewTabButton,
  defaultSettings() {
    return {};
  },
});
