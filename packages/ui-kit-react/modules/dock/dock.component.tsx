// The unity-like docking node: tree children fill panels by SLOT, the panel set +
// default placement come from node.settings, the user's arrangement (drag/resize/close) persists in
// localStorage — a preference, never content. dockview's css ships scoped like any module css
// (its one global `body{}` rule dies under the scope prefix — by design).
//
// COOPERATION is optional on both sides (@distrojs/ui dock contract): the dock registers a
// DockLayout manager in the page's DI and hands every panel a scoped DockTab (and every tab row a
// DockTabRow) — content that knows the contract may drive the layout or name its own tab; content
// that does not is hosted exactly as before.
import { defineComponentModule } from '@distrojs/react';
import { ProvideDi, useChildren, useDi, useSettings } from '@distrojs/react';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import {
  DockLayout,
  DockTab,
  DockTabRow,
  DOCK_LAYOUT_TOKEN,
  IDockOpenable,
  IDockTabInfo,
  withDockTab,
  withDockTabRow,
} from '@distrojs/ui';
import {
  DockviewApi,
  DockviewPanelApi,
  DockviewReact,
  IDockviewHeaderActionsProps,
  IDockviewPanelProps,
  themeLight,
} from 'dockview-react';
import 'dockview-react/dist/styles/dockview.css';
import './dock.styles.css';
import { useEffect, useMemo, useRef, useState } from 'react';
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

/** children with this slot render in every tab row's right corner (e.g. a "new tab" button) */
const TAB_ACTIONS_SLOT = 'tabActions';

/** children with this slot render when the LAST panel closes — the way back, never a dead end —
 * AND inside every fresh tab the "+" button opens (one content for both blanknesses) */
const EMPTY_SLOT = 'empty';

/** dynamic blank tabs live outside the declared panel set under this id prefix */
const EMPTY_TAB_PREFIX = 'empty:';

// the manager of the dock a given view api belongs to — how the panel/header components (rendered
// by dockview, not by us) find their way back without prop-drilling through a foreign renderer
const MANAGERS = new WeakMap<DockviewApi, DefaultDockLayout>();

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

// ---- the grid as GEOMETRY: every group gets its rectangle from the serialized layout, not from
// DOM pixels (a headless realm measures every element as 0×0, while the serialized sizes stay
// honest) — and adjacency is judged by shared edges, which survives arbitrary nesting -----------

interface ISerializedLeaf { readonly type: 'leaf'; readonly data: { views: string[]; activeView?: string; id: string }; readonly size?: number }

interface ISerializedBranch { readonly type: 'branch'; readonly data: TSerializedNode[]; readonly size?: number }

type TSerializedNode = ISerializedLeaf | ISerializedBranch;

interface ILeafBox { readonly leaf: ISerializedLeaf; readonly x: number; readonly y: number; readonly width: number; readonly height: number }

function leafBoxesOf(api: DockviewApi): ILeafBox[] {
  const { grid } = api.toJSON();
  const boxes: ILeafBox[] = [];
  const walk = (node: TSerializedNode, x: number, y: number, width: number, height: number, horizontal: boolean): void => {
    if (node.type === 'leaf') {
      boxes.push({ leaf: node, x, y, width, height });
      return;
    }
    let offset = 0;
    for (const child of node.data) {
      const size = child.size ?? (horizontal ? width : height) / node.data.length;
      if (horizontal) walk(child, x + offset, y, size, height, false);
      else walk(child, x, y + offset, width, size, true);
      offset += size;
    }
  };
  walk(grid.root as unknown as TSerializedNode, 0, 0, grid.width, grid.height, String(grid.orientation) === 'HORIZONTAL');
  return boxes;
}

const refViewOf = (leaf: ISerializedLeaf) => leaf.data.activeView ?? leaf.data.views[0];

/** edges within half a unit are the same edge — serialized sizes are floats */
const EDGE_EPSILON = 0.5;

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

type TAddPosition = { referencePanel: string; direction: 'left' | 'right' | 'above' | 'below' | 'within' };

/**
 * The OFFERED arrangement (left / center / right columns). The primary panel is found — or
 * created as a NEIGHBOUR of the widest group (a new group beside it, not a tab over it) — and
 * ends up active. Each companion is found and activated, unless that would cover the primary
 * (same group); a missing one is created on its declared side of the primary: among the groups
 * TOUCHING the primary's edge on that side, the first panel of a side takes the TOPMOST, every
 * later one takes the BOTTOMMOST (creating the bottom row when the strip has only one). Only an
 * offer — the user's own arrangement (drag/resize/close) persists over it.
 */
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
    const boxes = leafBoxesOf(api);
    const widest = boxes.reduce<ILeafBox | null>((best, b) => (b.width > (best?.width ?? -1) ? b : best), null);
    const reference = widest ? refViewOf(widest.leaf) : undefined;
    add(primaryDef, reference ? { referencePanel: reference, direction: 'right' } : undefined);
  }
  const primary = api.getPanel(detail.primary);
  if (!primary) return;

  // among the panels of one side, authoring order ranks them: the first seeks the TOP of the
  // side's strip, every later one seeks the BOTTOM (the default layout stacks them the same)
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
    const boxes = leafBoxesOf(api);
    const primaryBox = boxes.find((b) => b.leaf.data.views.includes(detail.primary));
    // the groups TOUCHING the primary's side edge — the "column" beside it, whatever the nesting
    const edge = def.dock === 'left' ? primaryBox?.x : (primaryBox ? primaryBox.x + primaryBox.width : undefined);
    const neighbours = primaryBox && edge !== undefined
      ? boxes.filter((b) => b.leaf !== primaryBox.leaf
        && Math.abs((def.dock === 'left' ? b.x + b.width : b.x) - edge) < EDGE_EPSILON)
      : [];
    if (neighbours.length === 0) {
      // nothing on that side of the primary yet — the panel starts the column
      add(def, { referencePanel: detail.primary, direction: DIRECTION[def.dock] }, SIDE_SIZE[def.dock]);
      continue;
    }
    const topmost = neighbours.reduce((best, b) => (b.y < best.y ? b : best));
    const bottommost = neighbours.reduce((best, b) => (b.y + b.height > best.y + best.height ? b : best));
    const topSeeker = (sideRank.get(slot) ?? 0) === 0;
    if (topSeeker) add(def, { referencePanel: refViewOf(topmost.leaf), direction: 'within' });
    // a single-row strip has no bottom row yet — the bottom-seeker creates it
    else if (neighbours.length === 1) add(def, { referencePanel: refViewOf(bottommost.leaf), direction: 'below' });
    else add(def, { referencePanel: refViewOf(bottommost.leaf), direction: 'within' });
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
    // absent — discarding for that would resurrect every close on reload. Blank tabs (the "+"
    // button's `empty:` ids) are dynamic by nature and legitimate at any time.
    if (storedIds.length === 0) return null;
    if (storedIds.some((id) => !declared.has(id) && !id.startsWith(EMPTY_TAB_PREFIX))) return null;
    return json;
  } catch {
    return null;
  }
}

// ---- the DI face of the dock (@distrojs/ui contract) -------------------------------------------

/**
 * The dock's layout manager: proxies the view api the component attaches on every mount. One
 * instance per realm — a re-mounted dock re-attaches rather than re-registering, so everyone's
 * resolved reference stays live.
 */
class DefaultDockLayout extends DockLayout {
  private api: DockviewApi | null = null;

  private panelSet: IDockPanel[] = [];

  private readonly tabMeta = new Map<string, Record<string, unknown>>();

  attach(api: DockviewApi, panels: IDockPanel[]): void {
    this.api = api;
    this.panelSet = panels;
  }

  open(slot: string): void {
    if (this.api) focusPanel(this.api, this.panelSet, slot);
  }

  arrange(primary: string, companions?: readonly string[]): void {
    if (this.api) arrangePanels(this.api, this.panelSet, { primary, companions });
  }

  activate(tabId: string): void {
    this.api?.getPanel(tabId)?.api.setActive();
  }

  tabs(): IDockTabInfo[] {
    return (this.api?.panels ?? []).map((p) => ({
      id: p.id,
      slot: (p.params as { slot?: string } | undefined)?.slot ?? p.id,
      title: p.title ?? '',
      meta: this.tabMeta.get(p.id) ?? {},
    }));
  }

  openable(): IDockOpenable[] {
    return this.panelSet.map(({ slot, title }) => ({ slot, title }));
  }

  /** open a panel as a tab of a SPECIFIC group — the "new tab" button of that row */
  openInGroup(groupId: string, slot: string): void {
    if (!this.api) return;
    const open = this.api.getPanel(slot);
    if (open) {
      open.api.setActive();
      return;
    }
    const wanted = this.panelSet.find((p) => p.slot === slot);
    if (!wanted) return;
    this.api.addPanel({
      id: wanted.slot,
      component: 'content',
      title: wanted.title,
      params: { slot: wanted.slot },
      position: { referenceGroup: groupId, direction: 'within' },
    });
  }

  /**
   * A FRESH BLANK tab in a specific group: renders the dock's `empty` slot — the very content
   * the emptied-out dock shows — under a dynamic id (a restored arrangement may already hold
   * some, so the id walks past every taken one).
   */
  openEmptyInGroup(groupId: string): void {
    if (!this.api) return;
    let ordinal = 1;
    while (this.api.getPanel(`${EMPTY_TAB_PREFIX}${ordinal}`)) ordinal += 1;
    this.api.addPanel({
      id: `${EMPTY_TAB_PREFIX}${ordinal}`,
      component: 'content',
      title: 'New tab',
      params: { slot: EMPTY_SLOT },
      position: { referenceGroup: groupId, direction: 'within' },
    });
  }

  mergeMeta(tabId: string, patch: Record<string, unknown>): void {
    this.tabMeta.set(tabId, { ...(this.tabMeta.get(tabId) ?? {}), ...patch });
  }
}

/** the per-panel handle content may (or may not) pick up to name its own tab */
class PanelTabHandle extends DockTab {
  constructor(
    private readonly panelApi: DockviewPanelApi,
    readonly slot: string,
    private readonly manager: DefaultDockLayout,
  ) {
    super();
  }

  get id(): string {
    return this.panelApi.id;
  }

  rename(title: string): void {
    this.panelApi.setTitle(title);
  }

  setMeta(meta: Record<string, unknown>): void {
    this.manager.mergeMeta(this.panelApi.id, meta);
  }

  onDidActivate(listener: () => void): () => void {
    const disposable = this.panelApi.onDidActiveChange((event) => {
      if (event.isActive) listener();
    });
    return () => disposable.dispose();
  }
}

class TabRowHandle extends DockTabRow {
  constructor(
    private readonly manager: DefaultDockLayout,
    private readonly groupId: string,
  ) {
    super();
  }

  openHere(slot: string): void {
    this.manager.openInGroup(this.groupId, slot);
  }

  openEmpty(): void {
    this.manager.openEmptyInGroup(this.groupId);
  }
}

// ---- the pieces dockview renders (content + tab-row corner) ------------------------------------

function PanelContent({ params, api, containerApi }: IDockviewPanelProps<{ slot: string }>) {
  const children = useChildren({ slot: params.slot, max: 'many' });
  const di = useDi(DI_CONTAINER_TOKEN);
  const scoped = useMemo(() => {
    const manager = MANAGERS.get(containerApi);
    return manager ? withDockTab(di, new PanelTabHandle(api, params.slot, manager)) : di;
  }, [di, containerApi, api, params.slot]);
  return (
    <ProvideDi di={scoped}>
      <div className="dock-panel-body">{children}</div>
    </ProvideDi>
  );
}

// every tab row's right corner hosts the `tabActions` children (e.g. an editor's "new tab"
// button); the row hands them its own DockTabRow so "open here" means THIS row
function TabRowActions({ containerApi, group }: IDockviewHeaderActionsProps) {
  const children = useChildren({ slot: TAB_ACTIONS_SLOT, max: 'many' });
  const di = useDi(DI_CONTAINER_TOKEN);
  const scoped = useMemo(() => {
    const manager = MANAGERS.get(containerApi);
    return manager ? withDockTabRow(di, new TabRowHandle(manager, group.id)) : di;
  }, [di, containerApi, group.id]);
  return (
    <ProvideDi di={scoped}>
      <div className="dock-tab-actions">{children}</div>
    </ProvideDi>
  );
}

export default defineComponentModule<IDockSettings>({
  Component() {
    const { storageKey, panels } = useSettings<IDockSettings>();
    const key = `distrojs-ui:${storageKey}`;
    const apiRef = useRef<DockviewApi | null>(null);
    const di = useDi(DI_CONTAINER_TOKEN);
    // when the LAST tab closes the grid is a dead void — the `empty` children take its place
    // (a message and a way back), so closing everything is never a soft lock
    const [empty, setEmpty] = useState(false);
    const emptyChildren = useChildren({ slot: EMPTY_SLOT, max: 'many' });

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
                       rightHeaderActionsComponent={TabRowActions}
                       onReady={({ api }) => {
                         apiRef.current = api;
                         // ONE manager per realm, re-attached on every mount: whoever resolved it
                         // earlier keeps a live reference (the contract side of @distrojs/ui)
                         const registered = di.hasByToken(DOCK_LAYOUT_TOKEN) ? di.getByToken(DOCK_LAYOUT_TOKEN) : null;
                         const manager = registered instanceof DefaultDockLayout ? registered : new DefaultDockLayout();
                         if (!registered) di.registerValueOfToken(DOCK_LAYOUT_TOKEN, manager);
                         manager.attach(api, panels);
                         MANAGERS.set(api, manager);
                         // subscribe BEFORE building: the initial arrangement (default or restored) is itself
                         // a burst of layout-change events — subscribing after would persist nothing until the
                         // first user drag
                         api.onDidLayoutChange(() => {
                           setEmpty(api.panels.length === 0);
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
                         setEmpty(api.panels.length === 0);
                       }}/>
        {empty && (
          <div className="dock-empty"
               data-test-id="dock-empty">
            {emptyChildren}
          </div>
        )}
      </div>
    );
  },
  defaultSettings() {
    return { storageKey: 'workbench', panels: [] };
  },
});
