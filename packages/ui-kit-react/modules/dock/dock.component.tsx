// The unity-like docking node: tree children fill panels by SLOT, the panel set +
// default placement come from node.settings, the user's arrangement (drag/resize/close) persists in
// localStorage — a preference, never content. dockview's css ships scoped like any module css
// (its one global `body{}` rule dies under the scope prefix — by design).
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useSettings } from '@distrojs/react';
import { DockviewApi, DockviewReact, IDockviewPanelProps, themeLight } from 'dockview-react';
import 'dockview-react/dist/styles/dockview.css';
import './dock.styles.css';
import { useEffect, useRef } from 'react';
import {
  DOCK_ARRANGE_EVENT,
  DOCK_FOCUS_EVENT,
  IDockArrangeDetail,
  IDockFocusDetail,
  IDockPanel,
  IDockSettings,
} from './dockCommon';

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
  // onDemand panels are NOT part of the first visit — they arrive when asked for (focus/arrange)
  const visible = panels.filter((p) => !p.onDemand);
  // the first center panel anchors the grid and MUST be added first — every other panel docks
  // relative to it (settings order is authoring order, not add order). A SECOND panel on the same
  // side SPLITS INSIDE that side's column/row (below for left/right, rightwards for bottom) —
  // NOT tabs: dockview renders only the ACTIVE tab's content, and workbench panels (palette +
  // tree) must be usable simultaneously.
  const anchor = visible.find((p) => p.dock === 'center') ?? visible[0];
  if (!anchor) return;
  api.addPanel({ id: anchor.slot, component: 'content', title: anchor.title, params: { slot: anchor.slot } });
  const sideAnchor: Partial<Record<IDockPanel['dock'], string>> = {};
  for (const p of visible) {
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

// ---- the grid as COLUMNS: read from the serialized layout, not from DOM pixels (a headless
// realm measures every element as 0×0, while the serialized sizes stay honest) -------------------

interface ISerializedLeaf { readonly type: 'leaf'; readonly data: { views: string[]; activeView?: string; id: string }; readonly size?: number }

interface ISerializedBranch { readonly type: 'branch'; readonly data: TSerializedNode[]; readonly size?: number }

type TSerializedNode = ISerializedLeaf | ISerializedBranch;

interface IColumn { readonly size: number; readonly leaves: ISerializedLeaf[] }

function leavesOf(node: TSerializedNode): ISerializedLeaf[] {
  return node.type === 'leaf' ? [node] : node.data.flatMap(leavesOf);
}

/** top-level vertical stripes of the grid, leaves listed top-to-bottom (reading order) */
function columnsOf(api: DockviewApi): IColumn[] {
  const { grid } = api.toJSON();
  const root = grid.root as unknown as TSerializedNode;
  if (root.type === 'leaf' || String(grid.orientation) !== 'HORIZONTAL') {
    return [{ size: grid.width, leaves: leavesOf(root) }];
  }
  return root.data.map((child) => ({ size: child.size ?? 0, leaves: leavesOf(child) }));
}

const refViewOf = (leaf: ISerializedLeaf) => leaf.data.activeView ?? leaf.data.views[0];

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

/**
 * The OFFERED arrangement (left / center / right columns). The primary panel is found — or
 * created as a NEIGHBOUR of the widest column (a new group beside it, not a tab over it) — and
 * ends up active. Each companion is found and activated, unless that would cover the primary
 * (same group); a missing one is created on its declared side of the primary's column: the first
 * panel of a side takes the column's TOP row, the rest take the BOTTOM. Only an offer — the
 * user's own arrangement (drag/resize/close) persists over it.
 */
type TAddPosition = { referencePanel: string; direction: 'left' | 'right' | 'above' | 'below' | 'within' };

function arrangePanels(api: DockviewApi, panels: IDockPanel[], detail: IDockArrangeDetail): void {
  const add = (p: IDockPanel, position?: TAddPosition, size?: { initialWidth?: number; initialHeight?: number }): void => {
    api.addPanel({
      id: p.slot,
      component: 'content',
      title: p.title,
      params: { slot: p.slot },
      ...(size ?? {}),
      ...(position ? { position } : {}),
    });
  };
  const primaryDef = panels.find((p) => p.slot === detail.primary);
  if (!primaryDef) return;
  if (!api.getPanel(detail.primary)) {
    const columns = columnsOf(api);
    const widest = columns.reduce<IColumn | null>((best, c) => (c.size > (best?.size ?? -1) ? c : best), null);
    const reference = widest?.leaves[0] ? refViewOf(widest.leaves[0]) : undefined;
    add(primaryDef, reference ? { referencePanel: reference, direction: 'right' } : undefined);
  }
  const primary = api.getPanel(detail.primary);
  if (!primary) return;

  // among the panels of one side, authoring order ranks them: the first seeks the TOP row of
  // the side's column, every later one seeks the BOTTOM (the default layout stacks them the same)
  const sideRank = new Map<string, number>();
  for (const side of ['left', 'right', 'bottom'] as const) {
    panels.filter((p) => p.dock === side).forEach((p, index) => sideRank.set(p.slot, index));
  }

  for (const slot of detail.companions ?? []) {
    const def = panels.find((p) => p.slot === slot);
    if (!def || slot === detail.primary) continue;
    const open = api.getPanel(slot);
    if (open) {
      // activating a tab that shares the primary's group would cover the primary — leave it be
      if (open.group.id !== primary.group.id) open.api.setActive();
      continue;
    }
    if (def.dock === 'center' || def.dock === 'bottom') {
      focusPanel(api, panels, slot); // no column story for these — the plain focus placement
      continue;
    }
    // geometry is re-read per companion: every addPanel reshapes the grid
    const columns = columnsOf(api);
    const primaryIndex = columns.findIndex((c) => c.leaves.some((l) => l.data.views.includes(detail.primary)));
    const target = def.dock === 'left'
      ? (primaryIndex > 0 ? columns[primaryIndex - 1] : null)
      : (primaryIndex >= 0 && primaryIndex < columns.length - 1 ? columns[primaryIndex + 1] : null);
    if (!target || target.leaves.length === 0) {
      // no column on that side of the primary yet — the panel starts it
      add(def, { referencePanel: detail.primary, direction: DIRECTION[def.dock] }, SIDE_SIZE[def.dock]);
      continue;
    }
    const topSeeker = (sideRank.get(slot) ?? 0) === 0;
    const topLeaf = target.leaves[0];
    const bottomLeaf = target.leaves[target.leaves.length - 1];
    if (topSeeker) add(def, { referencePanel: refViewOf(topLeaf), direction: 'within' });
    // a single-row column has no bottom row yet — the bottom-seeker creates it
    else if (target.leaves.length === 1) add(def, { referencePanel: refViewOf(bottomLeaf), direction: 'below' });
    else add(def, { referencePanel: refViewOf(bottomLeaf), direction: 'within' });
  }
  // the primary ends ACTIVE: companions activated their own groups along the way
  primary.api.setActive();
}

function storedArrangement(key: string, panels: IDockPanel[]): object | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const json = JSON.parse(raw) as { panels?: Record<string, unknown> } | null;
    const storedIds = Object.keys(json?.panels ?? {});
    const declared = new Set(panels.map((p) => p.slot));
    // the panel SET is authored in the editor; an arrangement mentioning a panel outside it is
    // stale. A SUBSET is legitimate: closed and never-yet-opened (onDemand) panels are simply
    // absent — discarding for that would resurrect every close on reload
    if (storedIds.length === 0 || storedIds.some((id) => !declared.has(id))) return null;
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

    // anyone may ask for a panel by slot (DOCK_FOCUS_EVENT) or for a whole working set
    // (DOCK_ARRANGE_EVENT) — the dock stays ignorant of who and why
    useEffect(() => {
      const onFocus = (event: Event): void => {
        const slot = (event as CustomEvent<IDockFocusDetail>).detail?.slot;
        if (apiRef.current && slot) focusPanel(apiRef.current, panels, slot);
      };
      const onArrange = (event: Event): void => {
        const detail = (event as CustomEvent<IDockArrangeDetail>).detail;
        if (apiRef.current && detail?.primary) arrangePanels(apiRef.current, panels, detail);
      };
      window.addEventListener(DOCK_FOCUS_EVENT, onFocus);
      window.addEventListener(DOCK_ARRANGE_EVENT, onArrange);
      return () => {
        window.removeEventListener(DOCK_FOCUS_EVENT, onFocus);
        window.removeEventListener(DOCK_ARRANGE_EVENT, onArrange);
      };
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
