// The unity-like docking node: tree children fill panels by SLOT, the panel set +
// default placement come from node.settings, the user's arrangement (drag/resize/close) persists in
// localStorage — a preference, never content. dockview's css ships scoped like any module css
// (its one global `body{}` rule dies under the scope prefix — by design).
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useSettings } from '@distrojs/react/hooks';
import { DockviewApi, DockviewReact, IDockviewPanelProps, themeLight } from 'dockview-react';
import 'dockview-react/dist/styles/dockview.css';
import './dock.styles.css';
import { useEffect, useRef } from 'react';
import { DOCK_FOCUS_EVENT, IDockFocusDetail, IDockPanel, IDockSettings } from './dockCommon';

const DIRECTION = { left: 'left', right: 'right', bottom: 'below', center: 'within' } as const;
// sane default proportions for side groups (the user's drag overrides persist anyway)
const SIDE_SIZE: Partial<Record<keyof typeof DIRECTION, { initialWidth?: number; initialHeight?: number }>> = {
  left: { initialWidth: 280 },
  right: { initialWidth: 320 },
  bottom: { initialHeight: 200 },
};

function PanelContent({ params }: IDockviewPanelProps<{ slot: string }>) {
  const children = useChildren({ slot: params.slot, max: 'many' });
  return <div className="dock-panel-body">{children}</div>;
}

function buildDefaultLayout(api: DockviewApi, panels: IDockPanel[]): void {
  // the first center panel anchors the grid and MUST be added first — every other panel docks
  // relative to it (settings order is authoring order, not add order). A SECOND panel on the same
  // side SPLITS INSIDE that side's column/row (below for left/right, rightwards for bottom) —
  // NOT tabs: dockview renders only the ACTIVE tab's content, and workbench panels (palette +
  // tree) must be usable simultaneously.
  const anchor = panels.find((p) => p.dock === 'center') ?? panels[0];
  if (!anchor) return;
  api.addPanel({ id: anchor.slot, component: 'content', title: anchor.title, params: { slot: anchor.slot } });
  const sideAnchor: Partial<Record<IDockPanel['dock'], string>> = {};
  for (const p of panels) {
    if (p === anchor) continue;
    const existing = p.dock === 'center' ? anchor.slot : sideAnchor[p.dock];
    api.addPanel({
      id: p.slot,
      component: 'content',
      title: p.title,
      params: { slot: p.slot },
      ...(existing ? {} : SIDE_SIZE[p.dock]),
      position: existing
        ? { referencePanel: existing, direction: p.dock === 'bottom' ? 'right' : 'below' }
        : { referencePanel: anchor.slot, direction: DIRECTION[p.dock] },
    });
    if (!existing) sideAnchor[p.dock] = p.slot;
  }
}

/**
 * Bring a panel forward. A panel the user has closed is gone from the layout, so it is re-created
 * next to whatever is on screen — better a panel back in an unexpected corner than a command that
 * silently does nothing.
 */
function focusPanel(api: DockviewApi, panels: IDockPanel[], slot: string): void {
  const open = api.getPanel(slot);
  if (open) {
    open.api.setActive();
    return;
  }
  const wanted = panels.find((p) => p.slot === slot);
  if (!wanted) return;
  const reference = api.panels[0]?.id;
  api.addPanel({
    id: wanted.slot,
    component: 'content',
    title: wanted.title,
    params: { slot: wanted.slot },
    ...SIDE_SIZE[wanted.dock],
    ...(reference ? { position: { referencePanel: reference, direction: DIRECTION[wanted.dock] } } : {}),
  });
}

function storedArrangement(key: string, panels: IDockPanel[]): object | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const json = JSON.parse(raw) as { panels?: Record<string, unknown> } | null;
    const storedIds = Object.keys(json?.panels ?? {}).sort();
    const currentIds = panels.map((p) => p.slot).sort();
    // the panel SET is authored in the editor; a user arrangement for another set is stale
    if (JSON.stringify(storedIds) !== JSON.stringify(currentIds)) return null;
    return json;
  } catch {
    return null;
  }
}

export default defineComponentModule<IDockSettings>({
  Component() {
    const { storageKey, panels } = useSettings<IDockSettings>();
    const key = `distrojs-ui:${storageKey}`;
    const apiRef = useRef<DockviewApi | null>(null);

    // anyone may ask for a panel by slot (DOCK_FOCUS_EVENT) — the dock stays ignorant of who and why
    useEffect(() => {
      const onFocus = (event: Event): void => {
        const slot = (event as CustomEvent<IDockFocusDetail>).detail?.slot;
        if (apiRef.current && slot) focusPanel(apiRef.current, panels, slot);
      };
      window.addEventListener(DOCK_FOCUS_EVENT, onFocus);
      return () => window.removeEventListener(DOCK_FOCUS_EVENT, onFocus);
    }, [panels]);

    // The dock renders LIVE in a preview realm too: the iframe isolation makes
    // self-instantiation safe — the recursion breaker is the CANVAS (no preview-in-preview).
    // Caveat: same-origin iframes share localStorage, so previewing the workbench itself
    // reads/writes the same arrangement key — same workbench, same preference, accepted.
    return (
      // theme via the v7 PROP — DockviewReact stamps its own theme class on the inner shell,
      // which would override any class we put on this wrapper (the default is abyss/dark)
      <div className="dock-host">
        <DockviewReact theme={themeLight}
                       components={{ content: PanelContent }}
                       onReady={({ api }) => {
                         apiRef.current = api;
                         // subscribe BEFORE building: the initial arrangement (default or restored) is itself
                         // a burst of layout-change events — subscribing after would persist nothing until the
                         // first user drag
                         api.onDidLayoutChange(() => {
                           try {
                             window.localStorage.setItem(key, JSON.stringify(api.toJSON()));
                           } catch { /* storage may be unavailable (private mode) — layout just won't persist */ }
                         });
                         const stored = storedArrangement(key, panels);
                         if (stored) {
                           try {
                             api.fromJSON(stored as Parameters<DockviewApi['fromJSON']>[0]);
                           } catch {
                             buildDefaultLayout(api, panels);
                           }
                         } else {
                           buildDefaultLayout(api, panels);
                         }
                       }}/>
      </div>
    );
  },
  defaultSettings() {
    return { storageKey: 'workbench', panels: [] };
  },
});
