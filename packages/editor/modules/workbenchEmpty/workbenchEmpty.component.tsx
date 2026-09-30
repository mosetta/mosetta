// The dock's EMPTY content, worn in TWO situations: over the dead grid when the last tab closes,
// and inside every fresh blank tab the "+" button opens. Which one it is the module reads from
// the DI itself — a blank TAB has a DockTab handle in scope, the overlay has none — so the words
// can fit the situation (and any other module using this slot polymorphically can do the same).
//
// The ways onward are Pages and Prefabs: the authored panel when the dock declares one, or the
// pages component OPENED BY REFERENCE (derived from this module's own; the prefabs are the same
// panel listing prefabs) — which is what lets a page holding nothing but a dock and this block
// wind itself up into the full workbench.
import { defineComponentModule } from '@mosetta/react';
import { useComponent, useDiOptional, useSettings } from '@mosetta/react';
import { windowEvents } from '@mosetta/runtime/dom';
import { DOCK_LAYOUT_TOKEN, DOCK_TAB_TOKEN } from '@mosetta/ui';
import { siblingReference } from '../content/moduleSiblings';
import '../content/workbenchScale.css';
import './workbenchEmpty.css';

// spelled out rather than imported: the dock is a block of another system — the event fallback
// keeps this module functional even without the DI contract in the container
const DOCK_FOCUS_EVENT = 'mosetta-ui:dock-focus';
const DEFAULT_PAGES_ID = 'pages';
const DEFAULT_PREFABS_ID = 'prefabs';

interface IWorkbenchEmptySettings {
  /** the authored pages panel's id */
  readonly pagesSlot?: string;
  /** the authored prefabs panel's id */
  readonly prefabsSlot?: string;
}

function WorkbenchEmpty() {
  const { pagesSlot = DEFAULT_PAGES_ID, prefabsSlot = DEFAULT_PREFABS_ID } = useSettings<IWorkbenchEmptySettings>();
  const layout = useDiOptional(DOCK_LAYOUT_TOKEN);
  // a blank TAB carries its own DockTab; the whole-dock-empty overlay carries none
  const tab = useDiOptional(DOCK_TAB_TOKEN);
  const own = useComponent().reference;
  const openPanel = (slot: string, title: string, settings?: Record<string, unknown>): void => {
    if (!layout) {
      windowEvents.emit(DOCK_FOCUS_EVENT, { slot });
      return;
    }
    if (layout.openable().some((panel) => panel.id === slot)) layout.open(slot);
    // the prefabs are the pages panel set to list them: a FRESH instance, or the open Pages
    // tab (same reference) would be found instead
    else layout.openComponent({ reference: siblingReference(own, 'pagesPanel'), title, ...(settings ? { settings } : {}) }, settings ? { fresh: true } : undefined);
  };
  return (
    <div className="workbench-empty"
         data-test-id="workbench-empty"
         data-empty-context={tab ? 'tab' : 'dock'}>
      <p className="workbench-empty__message">
        {tab ? 'This tab is empty. Start from the pages or the prefabs.' : 'Everything is closed. Start from the pages or the prefabs.'}
      </p>
      <div className="workbench-empty__doors">
        <button type="button"
                className="workbench-empty__pages"
                data-test-id="workbench-empty-pages-button"
                onClick={() => openPanel(pagesSlot, 'Pages')}>
          Pages
        </button>
        <button type="button"
                className="workbench-empty__pages"
                data-test-id="workbench-empty-prefabs-button"
                onClick={() => openPanel(prefabsSlot, 'Prefabs', { kind: 'prefabs' })}>
          Prefabs
        </button>
      </div>
    </div>
  );
}

export default defineComponentModule<IWorkbenchEmptySettings>({
  Component: WorkbenchEmpty,
  defaultSettings() {
    return { pagesSlot: DEFAULT_PAGES_ID, prefabsSlot: DEFAULT_PREFABS_ID };
  },
});
