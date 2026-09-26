// The dock's EMPTY content, worn in TWO situations: over the dead grid when the last tab closes,
// and inside every fresh blank tab the "+" button opens. Which one it is the module reads from
// the DI itself — a blank TAB has a DockTab handle in scope, the overlay has none — so the words
// can fit the situation (and any other module using this slot polymorphically can do the same).
//
// The way onward is Pages: the authored pages panel when the dock declares one, or the pages
// component OPENED BY REFERENCE (derived from this module's own) — which is what lets a page
// holding nothing but a dock and this block wind itself up into the full workbench.
import { defineComponentModule } from '@distrojs/react';
import { useComponent, useDiOptional, useSettings } from '@distrojs/react';
import { windowEvents } from '@distrojs/runtime/dom';
import { DOCK_LAYOUT_TOKEN, DOCK_TAB_TOKEN } from '@distrojs/ui';
import { siblingReference } from '../content/moduleSiblings';
import '../content/workbenchScale.css';
import './workbenchEmpty.css';

// spelled out rather than imported: the dock is a block of another system — the event fallback
// keeps this module functional even without the DI contract in the container
const DOCK_FOCUS_EVENT = 'distrojs-ui:dock-focus';
const DEFAULT_PAGES_ID = 'pages';

interface IWorkbenchEmptySettings {
  /** the authored pages panel's id — the one door this block opens */
  readonly pagesSlot?: string;
}

function WorkbenchEmpty() {
  const { pagesSlot = DEFAULT_PAGES_ID } = useSettings<IWorkbenchEmptySettings>();
  const layout = useDiOptional(DOCK_LAYOUT_TOKEN);
  // a blank TAB carries its own DockTab; the whole-dock-empty overlay carries none
  const tab = useDiOptional(DOCK_TAB_TOKEN);
  const own = useComponent().reference;
  const openPages = (): void => {
    if (!layout) {
      windowEvents.emit(DOCK_FOCUS_EVENT, { slot: pagesSlot });
      return;
    }
    if (layout.openable().some((panel) => panel.id === pagesSlot)) layout.open(pagesSlot);
    else layout.openComponent({ reference: siblingReference(own, 'pagesPanel'), title: 'Pages' });
  };
  return (
    <div className="workbench-empty"
         data-test-id="workbench-empty"
         data-empty-context={tab ? 'tab' : 'dock'}>
      <p className="workbench-empty__message">
        {tab ? 'This tab is empty. Start from the pages.' : 'Everything is closed. Start from the pages.'}
      </p>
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
    return { pagesSlot: DEFAULT_PAGES_ID };
  },
});
