// What the workbench shows when the LAST dock tab is closed — the dock renders its `empty` slot
// in place of the dead grid, and this block is that slot's content: a word of explanation and the
// one door back (Pages). Without it, closing everything would be a soft lock with no visible way
// to wind the editor back up.
import { defineComponentModule } from '@distrojs/react';
import { useDiOptional, useSettings } from '@distrojs/react';
import { windowEvents } from '@distrojs/runtime/dom';
import { DOCK_LAYOUT_TOKEN } from '@distrojs/ui';
import './workbenchEmpty.css';

// spelled out rather than imported: the dock is a block of another system — the event fallback
// keeps this module functional even without the DI contract in the container
const DOCK_FOCUS_EVENT = 'distrojs-ui:dock-focus';
const DEFAULT_PAGES_SLOT = 'pages';

interface IWorkbenchEmptySettings {
  /** the dock panel that lists the pages — the one door this block opens */
  readonly pagesSlot?: string;
}

function WorkbenchEmpty() {
  const { pagesSlot = DEFAULT_PAGES_SLOT } = useSettings<IWorkbenchEmptySettings>();
  const layout = useDiOptional(DOCK_LAYOUT_TOKEN);
  const openPages = (): void => {
    if (layout) layout.open(pagesSlot);
    else windowEvents.emit(DOCK_FOCUS_EVENT, { slot: pagesSlot });
  };
  return (
    <div className="workbench-empty"
         data-test-id="workbench-empty">
      <p className="workbench-empty__message">Every panel is closed. Open the pages to start again.</p>
      <button type="button"
              className="workbench-empty__pages"
              data-test-id="workbench-empty-pages-button"
              onClick={openPages}>
        Pages
      </button>
    </div>
  );
}

export default defineComponentModule<IWorkbenchEmptySettings>({
  Component: WorkbenchEmpty,
  defaultSettings() {
    return { pagesSlot: DEFAULT_PAGES_SLOT };
  },
});
