// The "+" in every tab row: opens a menu of the dock's openable panels, and the chosen one comes
// up as a tab of THIS row (the row hands us its own handle). The whole feature is COOPERATION
// with the hosting dock — both tokens are optional, and without a layout manager the button
// simply is not there.
import { defineComponentModule } from '@distrojs/react';
import { useDiOptional } from '@distrojs/react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DOCK_LAYOUT_TOKEN, DOCK_TAB_ROW_TOKEN } from '@distrojs/ui';
import './newTabButton.css';

function NewTabButton() {
  const layout = useDiOptional(DOCK_LAYOUT_TOKEN);
  const row = useDiOptional(DOCK_TAB_ROW_TOKEN);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);

  // any click elsewhere folds the menu — it is a transient offer, not a panel
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      const target = event.target as { closest?: (sel: string) => unknown } | null;
      if (target?.closest?.('[data-test-id="new-tab-menu"], [data-test-id="new-tab-button"]')) return;
      setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  if (!layout) return null; // no cooperating dock — no tab management to offer

  const toggle = (): void => {
    const rect = buttonRef.current?.getBoundingClientRect();
    setAnchor(rect ? { top: rect.bottom + 4, right: window.innerWidth - rect.right } : { top: 8, right: 8 });
    setOpen((was) => !was);
  };
  const openTab = (slot: string): void => {
    // the row's own handle means "as a tab HERE"; without one, the declared side decides
    if (row) row.openHere(slot);
    else layout.open(slot);
    setOpen(false);
  };

  return (
    <>
      <button ref={buttonRef}
              type="button"
              className="new-tab-button"
              data-test-id="new-tab-button"
              title="open a panel here"
              onClick={toggle}>
        +
      </button>
      {open && createPortal(
        // portalled to the body: the tab row clips its own corner, and a menu under the clip
        // would be a button that seems to do nothing
        <div className="new-tab-menu"
             data-test-id="new-tab-menu"
             style={{ top: `${anchor?.top ?? 8}px`, right: `${anchor?.right ?? 8}px` }}>
          {layout.openable().map((panel) => (
            <button key={panel.slot}
                    type="button"
                    className="new-tab-menu__option"
                    data-test-id="new-tab-option"
                    data-slot={panel.slot}
                    onClick={() => openTab(panel.slot)}>
              {panel.title}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}

export default defineComponentModule({
  Component: NewTabButton,
  defaultSettings() {
    return {};
  },
});
