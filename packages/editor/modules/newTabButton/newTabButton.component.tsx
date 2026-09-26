// The "+" in every tab row: opens a FRESH BLANK tab in that row — the same `empty` slot the
// emptied-out dock shows (one content for both blanknesses: a message and the way to the pages).
// The whole feature is COOPERATION with the hosting dock — the row handle is optional, and
// without one the button simply is not there.
import { defineComponentModule } from '@distrojs/react';
import { useDiOptional } from '@distrojs/react';
import { DOCK_TAB_ROW_TOKEN } from '@distrojs/ui';
import '../content/workbenchScale.css';
import './newTabButton.css';

function NewTabButton() {
  const row = useDiOptional(DOCK_TAB_ROW_TOKEN);
  if (!row) return null; // no cooperating dock row — no tab to offer

  return (
    <button type="button"
            className="new-tab-button"
            data-test-id="new-tab-button"
            title="new tab"
            onClick={() => row.openEmpty()}>
      +
    </button>
  );
}

export default defineComponentModule({
  Component: NewTabButton,
  defaultSettings() {
    return {};
  },
});
