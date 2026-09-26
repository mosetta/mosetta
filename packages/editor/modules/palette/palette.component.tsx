import { defineComponentModule } from '@distrojs/react';
import { useIsPreviewMode } from '@distrojs/react';
import '../content/workbenchScale.css';
import './palette.css';
import { ICatalogEntry } from '@distrojs/content';
import { useSelectionEditingSession } from '../content/useEditingSession';
import { BlockPicker } from '../content/blockPicker';

// The docked PALETTE panel. Blocks are normally inserted through the canvas's popover, opened by
// a "+" in the preview (canvas/insertPopover.tsx); a workbench that still docks this panel gets
// the same picker here (content/blockPicker.tsx) — search, branches, insert at the picked place.

/**
 * The SPECIMEN catalog — a substitution of DATA, from necessity (code-conventions §7a): the
 * catalog is a backend request, and a preview must look the same every time regardless of which
 * app happens to be open. Everything else — markup, grouping, hover, collapse — is the live
 * component below, which never forks.
 */
const specimenEntry = (namespace: string, version: string, name: string): ICatalogEntry => ({
  id: `_ns_${namespace}_t_component_n_${name}_v_${version.replaceAll('.', '_')}`,
  reference: { namespace, name, version, type: 'component' },
  hasEditor: false,
});

const SPECIMEN_COMPONENTS: readonly ICatalogEntry[] = [
  ...['heroBanner', 'productCard', 'reviewStars'].map((name) => specimenEntry('acme-ui', '1.2.0', name)),
  ...['cartButton', 'checkoutForm'].map((name) => specimenEntry('acme-shop', '2.1.0', name)),
];

function Palette() {
  const previewMode = useIsPreviewMode();
  // the palette acts on the picked PLACE (insertion point), and the place lives in the session
  // where the pick happened — the selection anchor, immune to hover switching the active canvas
  // while the pointer travels here
  const { session, state } = useSelectionEditingSession();
  const point = state.insertionPoint;
  // the place speaks the preview's own relative words ("add before heading")
  const placeWords = point ? (point.label ?? `insert into ${point.parentId}`) : '';
  // Always the same strip, whatever it says — a hint that appears and disappears would shift the
  // whole list under the pointer. The panel's own tab already says "Palette", so no title here.
  const hint = !state.doc
    ? 'Open a page draft to insert blocks'
    : point
      ? `Pick a block to ${placeWords}`
      : 'Press “+” in the preview to choose where a block goes';

  return (
    // dock-panel-flush: the panel's own padding goes away, so the waiting frame can run along
    // its inner edge instead of floating inside a gutter
    <div className={`palette dock-panel-flush${point ? ' palette--waiting' : ''}`}
         data-test-id="palette"
         data-palette-waiting={point ? `${point.parentId}:${point.slot}` : undefined}>
      {!state.inspecting && (
        <div className="palette__warning"
             data-test-id="palette-warning"
             data-palette-warning>
          <span aria-hidden="true">⚠</span>
          <span>The inspector is off — turn it back on in the preview to add anything</span>
        </div>
      )}
      <div className="palette__hint"
           data-test-id="palette-hint"
           data-palette-hint={state.doc ? (point ? 'pick-component' : 'pick-place') : 'no-draft'}>{hint}</div>
      <BlockPicker session={session}
                   point={point}
                   specimen={previewMode ? SPECIMEN_COMPONENTS : undefined} />
    </div>
  );
}

export default defineComponentModule({
  Component: Palette,
  defaultSettings() {
    return {};
  },
});
