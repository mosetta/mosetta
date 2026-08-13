// The unity-like docking node. A tab's CONTENT is a component: the dock's authored CHILDREN are
// only the offered first-visit layout (no slots — a child list plus a panels config pairing
// children with tabs), and at runtime ANY component may be opened by reference through the DI
// contract — which is how a page holding nothing but a dock and a blank-tab block winds itself
// up into a full workbench, click by click. The user's arrangement (drag/resize/close, dynamic
// tabs with their references) persists in localStorage — a preference, never content. dockview's
// css ships scoped like any module css.
//
// COOPERATION is optional on both sides (@distrojs/ui dock contract): the dock registers a
// DockLayout manager in the page's DI and hands every panel a scoped DockTab (and every tab row a
// DockTabRow) — content that knows the contract may drive the layout or name its own tab; content
// that does not is hosted exactly as before.
import { defineComponentModule } from '@distrojs/react';
import { ModuleTreeNodeRenderer, ProvideDiScope, useChildEntries, useDi, useDiScope, useSettings } from '@distrojs/react';
import { BlockScope, DI_CONTAINER_TOKEN, DiContainer } from '@distrojs/di';
import {
  DockLayout,
  DockTab,
  DockTabRow,
  DOCK_LAYOUT_TOKEN,
  DOCK_TAB_ROW_TOKEN,
  DOCK_TAB_TOKEN,
  IDockComponent,
  IDockOpenOptions,
  IDockOpenable,
  IDockTabInfo,
  IDockWant,
} from '@distrojs/ui';
import {
  DockviewApi,
  DockviewPanelApi,
  DockviewReact,
  IDockviewHeaderActionsProps,
  IDockviewPanelProps,
  IWatermarkPanelProps,
  themeLight,
} from 'dockview-react';
import 'dockview-react/dist/styles/dockview.css';
import './dock.styles.css';
import { ReactNode, useEffect, useRef, useState } from 'react';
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

/** dynamic blank tabs live under this id prefix, outside the authored panel set */
const EMPTY_TAB_PREFIX = 'empty:';

/** dynamic component tabs (opened by reference) live under this one */
const COMPONENT_TAB_PREFIX = 'component:';

/** what a dockview panel's params say about its content */
interface IPanelParams {
  /** the id of the dock CHILD whose subtree fills the panel (authored panels, blank tabs) */
  readonly child?: string;
  /** a component opened by REFERENCE — rendered as a synthesized node, settings included */
  readonly reference?: string;
  readonly settings?: Record<string, unknown>;
  /** pre-slot-era arrangements carried the panel id here — resolved against the authored set */
  readonly slot?: string;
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
  api.addPanel({ id: anchor.id, component: 'content', title: anchor.title, params: { child: anchor.child } });
  const sideAnchor: Partial<Record<IDockPanel['dock'], string>> = {};
  for (const p of visible) {
    if (p === anchor) continue;
    const existing = p.dock === 'center' ? anchor.id : sideAnchor[p.dock];
    api.addPanel({
      id: p.id,
      component: 'content',
      title: p.title,
      params: { child: p.child },
      ...(existing ? {} : SIDE_SIZE[p.dock]),
      position: existing
        ? { referencePanel: existing, direction: p.dock === 'bottom' ? 'right' : 'below' }
        : { referencePanel: anchor.id, direction: DIRECTION[p.dock] },
    });
    if (!existing) sideAnchor[p.dock] = p.id;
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

function storedArrangement(key: string, panels: IDockPanel[]): object | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const json = JSON.parse(raw) as { panels?: Record<string, { params?: IPanelParams }> } | null;
    const stored = Object.entries(json?.panels ?? {});
    const declared = new Set(panels.map((p) => p.id));
    // the AUTHORED panel set comes from the editor; an arrangement naming an unknown authored
    // panel is stale. A SUBSET is legitimate (closed and never-yet-opened panels are absent —
    // discarding for that would resurrect every close), and DYNAMIC tabs — blank ones and
    // components opened by reference — are legitimate at any time: that is the point of them.
    if (stored.length === 0) return null;
    const known = ([id, panel]: [string, { params?: IPanelParams }]): boolean => declared.has(id)
      || id.startsWith(EMPTY_TAB_PREFIX)
      || typeof panel.params?.reference === 'string';
    if (stored.some((entry) => !known(entry))) return null;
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

  private emptyChild: string | undefined;

  /** authored panels' root references (read off the child docs) — the find-by-reference index */
  private declaredRefs = new Map<string, string>();

  private readonly tabMeta = new Map<string, Record<string, unknown>>();

  private readonly changeListeners = new Set<() => void>();

  attach(api: DockviewApi, settings: IDockSettings): void {
    this.api = api;
    this.panelSet = settings.panels;
    this.emptyChild = settings.emptyChild;
  }

  declareRefs(refs: Map<string, string>): void {
    this.declaredRefs = refs;
  }

  open(id: string): void {
    if (this.api) this.focusAuthored(id);
  }

  openComponent(component: IDockComponent, options?: IDockOpenOptions): string | null {
    if (!this.api) return null;
    if (!options?.fresh) {
      const open = this.tabs().find((tab) => tab.reference === component.reference);
      if (open) {
        this.activate(open.id);
        return open.id;
      }
    }
    // beside a NAMED tab (its group), else the ACTIVE group — where the asking click happened,
    // or wherever the user last was; an empty dock simply gets its first group
    const besideGroup = options?.beside ? this.api.getPanel(options.beside)?.group.id : undefined;
    const group = besideGroup ?? this.api.activeGroup?.id;
    const id = this.freeId(COMPONENT_TAB_PREFIX);
    this.api.addPanel({
      id,
      component: 'content',
      title: component.title,
      params: { reference: component.reference, ...(component.settings ? { settings: component.settings } : {}) },
      ...(group ? { position: { referenceGroup: group, direction: 'within' } } : {}),
    });
    return id;
  }

  arrange(primary: IDockWant, companions: readonly IDockWant[] = []): void {
    if (this.api) this.arrangePanels(primary, companions);
  }

  activate(tabId: string): void {
    this.api?.getPanel(tabId)?.api.setActive();
  }

  tabs(): IDockTabInfo[] {
    return (this.api?.panels ?? []).map((p) => {
      const params = (p.params ?? {}) as IPanelParams;
      // declaredRefs is keyed by the PANEL id — an authored tab's id (legacy slot-era
      // arrangements carried it in params.slot, current ones ARE the panel id)
      const reference = params.reference ?? this.declaredRefs.get(params.slot ?? p.id);
      return {
        id: p.id,
        title: p.title ?? '',
        ...(reference ? { reference } : {}),
        meta: this.tabMeta.get(p.id) ?? {},
      };
    });
  }

  openable(): IDockOpenable[] {
    return this.panelSet.map(({ id, title }) => ({ id, title }));
  }

  onDidChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** the component reports every dockview layout change here (one wire per attach) */
  notifyChanged(): void {
    for (const listener of this.changeListeners) listener();
  }

  /** open an authored panel as a tab of a SPECIFIC group — a tab row asked for it by id */
  openInGroup(groupId: string, id: string): void {
    if (!this.api) return;
    const open = this.api.getPanel(id);
    if (open) {
      open.api.setActive();
      return;
    }
    const wanted = this.panelSet.find((p) => p.id === id);
    if (!wanted) return;
    this.api.addPanel({
      id: wanted.id,
      component: 'content',
      title: wanted.title,
      params: { child: wanted.child },
      position: { referenceGroup: groupId, direction: 'within' },
    });
  }

  /**
   * A FRESH BLANK tab in a specific group: renders the dock's empty content — the very thing the
   * emptied-out dock shows — under a dynamic id (a restored arrangement may already hold some,
   * so the id walks past every taken one).
   */
  openEmptyInGroup(groupId: string): void {
    if (!this.api || !this.emptyChild) return;
    this.api.addPanel({
      id: this.freeId(EMPTY_TAB_PREFIX),
      component: 'content',
      title: 'New tab',
      params: { child: this.emptyChild },
      position: { referenceGroup: groupId, direction: 'within' },
    });
  }

  mergeMeta(tabId: string, patch: Record<string, unknown>): void {
    this.tabMeta.set(tabId, { ...(this.tabMeta.get(tabId) ?? {}), ...patch });
  }

  private freeId(prefix: string): string {
    let ordinal = 1;
    while (this.api!.getPanel(`${prefix}${ordinal}`)) ordinal += 1;
    return `${prefix}${ordinal}`;
  }

  /**
   * Bring an authored panel forward. A panel the user has closed is gone from the layout, so it
   * is re-created next to whatever is on screen — better a panel back in an unexpected corner
   * than a command that silently does nothing.
   */
  private focusAuthored(id: string): void {
    const api = this.api!;
    const open = api.getPanel(id);
    if (open) {
      open.api.setActive();
      return;
    }
    const wanted = this.panelSet.find((p) => p.id === id);
    if (!wanted) return;
    const reference = api.panels[0]?.id;
    api.addPanel({
      id: wanted.id,
      component: 'content',
      title: wanted.title,
      params: { child: wanted.child },
      ...SIDE_SIZE[wanted.dock],
      ...(reference ? { position: { referencePanel: reference, direction: DIRECTION[wanted.dock] } } : {}),
    });
  }

  /** what a WANT resolves to among OPEN tabs, if anything */
  private openTabOf(want: IDockWant): IDockTabInfo | null {
    const all = this.tabs();
    if (want.id) {
      const byId = all.find((tab) => tab.id === want.id);
      if (byId) return byId;
    }
    if (want.reference) {
      const byRef = all.find((tab) => tab.reference === want.reference);
      if (byRef) return byRef;
    }
    return null;
  }

  /** how a WANT is created when no open tab matches: the authored panel, or the component */
  private addWanted(want: IDockWant, position?: { referencePanel?: string; referenceGroup?: string; direction: 'left' | 'right' | 'above' | 'below' | 'within' }, size?: { initialWidth?: number; initialHeight?: number }): void {
    const api = this.api!;
    const authored = want.id ? this.panelSet.find((p) => p.id === want.id) : undefined;
    if (authored) {
      api.addPanel({
        id: authored.id,
        component: 'content',
        title: authored.title,
        params: { child: authored.child },
        ...(size ?? {}),
        ...(position ? { position } : {}),
      });
      return;
    }
    if (!want.reference) return;
    api.addPanel({
      id: this.freeId(COMPONENT_TAB_PREFIX),
      component: 'content',
      title: want.title ?? want.reference,
      params: { reference: want.reference, ...(want.settings ? { settings: want.settings } : {}) },
      ...(size ?? {}),
      ...(position ? { position } : {}),
    });
  }

  /**
   * The OFFERED arrangement (left / center / right columns). The primary is found — or created
   * as a NEIGHBOUR of the widest group (a new group beside it, not a tab over it) — and ends up
   * active. Each companion is found and activated, unless that would cover the primary (same
   * group); a missing one is created on its wished side of the primary: among the groups
   * TOUCHING the primary's edge on that side, the first want of a side takes the TOPMOST, every
   * later one takes the BOTTOMMOST (creating the bottom row when the strip has only one). Only
   * an offer — the user's own arrangement (drag/resize/close) persists over it.
   */
  private arrangePanels(primaryWant: IDockWant, companions: readonly IDockWant[]): void {
    const api = this.api!;
    let primaryTab = this.openTabOf(primaryWant);
    const buildingFresh = primaryTab === null;
    if (!primaryTab) {
      const boxes = leafBoxesOf(api);
      const widest = boxes.reduce<ILeafBox | null>((best, b) => (b.width > (best?.width ?? -1) ? b : best), null);
      const reference = widest ? refViewOf(widest.leaf) : undefined;
      this.addWanted(primaryWant, reference ? { referencePanel: reference, direction: 'right' } : undefined);
      primaryTab = this.openTabOf(primaryWant);
    }
    const primary = primaryTab ? api.getPanel(primaryTab.id) : null;
    if (!primary) return;

    // among the wants of one side, order ranks them: the first seeks the TOP of the side's
    // strip, every later one seeks the BOTTOM (the default layout stacks them the same)
    const sideSeen = new Map<string, number>();

    for (const want of companions) {
      const openTab = this.openTabOf(want);
      if (openTab) {
        const open = api.getPanel(openTab.id);
        // activating a tab that shares the primary's group would cover the primary — leave it be
        if (open && open.group.id !== primary.group.id) open.api.setActive();
        continue;
      }
      const side = want.dock ?? this.panelSet.find((p) => p.id === want.id)?.dock ?? 'left';
      if (side === 'center' || side === 'bottom') {
        if (want.id) this.focusAuthored(want.id);
        else this.addWanted(want, { referenceGroup: primary.group.id, direction: 'within' });
        continue;
      }
      // geometry is re-read per companion: every addPanel reshapes the grid
      const boxes = leafBoxesOf(api);
      const primaryBox = boxes.find((b) => b.leaf.data.views.includes(primary.id));
      const edge = side === 'left' ? primaryBox?.x : (primaryBox ? primaryBox.x + primaryBox.width : undefined);
      const neighbours = primaryBox && edge !== undefined
        ? boxes.filter((b) => b.leaf !== primaryBox.leaf
          && Math.abs((side === 'left' ? b.x + b.width : b.x) - edge) < EDGE_EPSILON)
        : [];
      const rank = sideSeen.get(side) ?? 0;
      sideSeen.set(side, rank + 1);
      if (neighbours.length === 0) {
        // nothing on that side of the primary yet — the want starts the column
        this.addWanted(want, { referencePanel: primary.id, direction: DIRECTION[side] }, SIDE_SIZE[side]);
        continue;
      }
      const topmost = neighbours.reduce((best, b) => (b.y < best.y ? b : best));
      const bottommost = neighbours.reduce((best, b) => (b.y + b.height > best.y + best.height ? b : best));
      if (rank === 0) this.addWanted(want, { referencePanel: refViewOf(topmost.leaf), direction: 'within' });
      // a single-row strip has no bottom row yet — the bottom-seeker creates it
      else if (neighbours.length === 1) this.addWanted(want, { referencePanel: refViewOf(bottommost.leaf), direction: 'below' });
      else this.addWanted(want, { referencePanel: refViewOf(bottommost.leaf), direction: 'within' });
    }
    // the primary ends ACTIVE: companions activated their own groups along the way
    primary.api.setActive();
    // a FRESH build normalizes the widths: splits are 50/50 by dockview's nature, so without
    // this the remnant column (pages) keeps half the screen and the primary is left with what
    // the right strip did not take — the exact opposite of a workspace. A re-arrange over an
    // existing primary touches nothing: those widths are the user's.
    if (buildingFresh) this.normalizeSideWidths(primary.id);
  }

  /** side strips get their modest defaults, the primary keeps the remainder */
  private normalizeSideWidths(primaryId: string): void {
    const api = this.api!;
    const boxes = leafBoxesOf(api);
    const primaryBox = boxes.find((b) => b.leaf.data.views.includes(primaryId));
    if (!primaryBox) return;
    for (const side of ['left', 'right'] as const) {
      const width = SIDE_SIZE[side]?.initialWidth;
      if (!width) continue;
      const edge = side === 'left' ? primaryBox.x : primaryBox.x + primaryBox.width;
      const neighbours = boxes.filter((b) => b.leaf !== primaryBox.leaf
        && Math.abs((side === 'left' ? b.x + b.width : b.x) - edge) < EDGE_EPSILON);
      for (const neighbour of neighbours) {
        api.getPanel(refViewOf(neighbour.leaf))?.group.api.setSize({ width });
      }
    }
  }
}

/** the per-panel handle content may (or may not) pick up to name its own tab */
class PanelTabHandle extends DockTab {
  constructor(
    private readonly panelApi: DockviewPanelApi,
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

  openHere(id: string): void {
    this.manager.openInGroup(this.groupId, id);
  }

  openEmpty(): void {
    this.manager.openEmptyInGroup(this.groupId);
  }
}

// the panel/header components (rendered by dockview, not by us) find their manager through the
// DI token — the dock REGISTERS it during its own render, which always precedes any panel render,
// so there is no registration race for a panel's first render to lose
function managerOf(di: DiContainer): DefaultDockLayout | null {
  const registered = di.hasByToken(DOCK_LAYOUT_TOKEN) ? di.getByToken(DOCK_LAYOUT_TOKEN) : null;
  return registered instanceof DefaultDockLayout ? registered : null;
}

// ---- the pieces dockview renders (content + tab-row corner) ------------------------------------

/** what fills a panel: an authored child's subtree, or a component synthesized from a reference */
function usePanelContent(panelId: string, params: IPanelParams): ReactNode {
  const entries = useChildEntries();
  const { panels, emptyChild } = useSettings<IDockSettings>();
  if (params.reference) {
    return (
      <ModuleTreeNodeRenderer moduleTreeNode={{
        id: `dock-${panelId}`,
        reference: params.reference,
        children: [],
        ...(params.settings ? { settings: params.settings } : {}),
      }}
                              inheritedSsr={false} />
    );
  }
  // pre-slot-era arrangements: `slot` carried the authored panel id, blank tabs said 'empty'
  const childId = params.child
    ?? (params.slot === 'empty' ? emptyChild : panels.find((p) => p.id === params.slot)?.child)
    ?? panels.find((p) => p.id === panelId)?.child;
  return entries.find((entry) => entry.node.id === childId)?.child ?? null;
}

function PanelContent({ params, api }: IDockviewPanelProps<IPanelParams>) {
  const content = usePanelContent(api.id, params);
  const di = useDi(DI_CONTAINER_TOKEN);
  const manager = managerOf(di);
  // the panel's OWN scope, with its DockTab registered in it: every block of the panel's subtree
  // resolves the handle up the scope chain. Born during the render (the subtree resolves in ITS
  // renders, which come after this one); the registration dies with the scope on unmount.
  const parentScope = useDiScope();
  const [scope] = useState(() => {
    const panelScope = new BlockScope(parentScope);
    di.registerScope(panelScope);
    if (manager) di.registerValueOfToken(DOCK_TAB_TOKEN, new PanelTabHandle(api, manager), panelScope);
    return panelScope;
  });
  useEffect(() => () => di.disposeScope(scope), [di, scope]);
  return (
    <ProvideDiScope scope={scope}>
      <div className="dock-panel-body">{content}</div>
    </ProvideDiScope>
  );
}

// the WATERMARK is what dockview itself lays over the void when the last panel closes — rendering
// the empty child THERE (instead of a sibling overlay) means nothing transparent ever sits between
// the user and the way back: dockview's default watermark is a click-eating clear div
function EmptyWatermark(_props: IWatermarkPanelProps) {
  const entries = useChildEntries();
  const { emptyChild } = useSettings<IDockSettings>();
  const content = entries.find((entry) => entry.node.id === emptyChild)?.child ?? null;
  return (
    <div className="dock-empty"
         data-test-id="dock-empty">
      {content}
    </div>
  );
}

// every tab row's right corner hosts the tabActions child (e.g. an editor's "new tab" button);
// the row hands it its own DockTabRow so "open here" means THIS row
function TabRowActions({ group }: IDockviewHeaderActionsProps) {
  const entries = useChildEntries();
  const { tabActionsChild } = useSettings<IDockSettings>();
  const di = useDi(DI_CONTAINER_TOKEN);
  const manager = managerOf(di);
  // same pattern as PanelContent: the row's scope carries its DockTabRow for the corner's subtree
  const parentScope = useDiScope();
  const [scope] = useState(() => {
    const rowScope = new BlockScope(parentScope);
    di.registerScope(rowScope);
    if (manager) di.registerValueOfToken(DOCK_TAB_ROW_TOKEN, new TabRowHandle(manager, group.id), rowScope);
    return rowScope;
  });
  useEffect(() => () => di.disposeScope(scope), [di, scope]);
  const content = entries.find((entry) => entry.node.id === tabActionsChild)?.child ?? null;
  return (
    <ProvideDiScope scope={scope}>
      <div className="dock-tab-actions">{content}</div>
    </ProvideDiScope>
  );
}

export default defineComponentModule<IDockSettings>({
  Component() {
    const settings = useSettings<IDockSettings>();
    const { storageKey, panels } = settings;
    const key = `distrojs-ui:${storageKey}`;
    const apiRef = useRef<DockviewApi | null>(null);
    const di = useDi(DI_CONTAINER_TOKEN);
    // the manager exists (and sits in the DI) from the dock's FIRST render — before dockview
    // renders a single panel — so every panel's first render already finds its DockTab; the
    // view api arrives later, in onReady (attach)
    const [manager] = useState(() => new DefaultDockLayout());
    if (!di.hasByToken(DOCK_LAYOUT_TOKEN)) di.registerValueOfToken(DOCK_LAYOUT_TOKEN, manager);
    const entries = useChildEntries();

    // the authored panels' ROOT REFERENCES — the manager's find-by-reference index (children may
    // arrive/change with live edits, so this follows the entries)
    useEffect(() => {
      const refs = new Map<string, string>();
      for (const p of panels) {
        const entry = entries.find((e) => e.node.id === p.child);
        if (entry) refs.set(p.id, entry.node.reference);
      }
      manager.declareRefs(refs);
    }, [entries, panels, manager]);

    // anyone may ask for a panel by id (DOCK_FOCUS_EVENT) or for a working set of authored
    // panels (DOCK_ARRANGE_EVENT) — the dock stays ignorant of who and why; richer asks
    // (references, settings) go through the DI contract
    useEffect(() => {
      const onFocus = (event: Event): void => {
        const id = (event as CustomEvent<IDockFocusDetail>).detail?.slot;
        if (id) manager.open(id);
      };
      const onArrange = (event: Event): void => {
        const detail = (event as CustomEvent<IDockArrangeDetail>).detail;
        if (detail?.primary) {
          manager.arrange({ id: detail.primary }, (detail.companions ?? []).map((id) => ({ id })));
        }
      };
      window.addEventListener(DOCK_FOCUS_EVENT, onFocus);
      window.addEventListener(DOCK_ARRANGE_EVENT, onArrange);
      return () => {
        window.removeEventListener(DOCK_FOCUS_EVENT, onFocus);
        window.removeEventListener(DOCK_ARRANGE_EVENT, onArrange);
      };
    }, [manager]);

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
                       watermarkComponent={EmptyWatermark}
                       onReady={({ api }) => {
                         apiRef.current = api;
                         manager.attach(api, settings);
                         // subscribe BEFORE building: the initial arrangement (default or restored) is itself
                         // a burst of layout-change events — subscribing after would persist nothing until the
                         // first user drag
                         api.onDidLayoutChange(() => {
                           try {
                             window.localStorage.setItem(key, JSON.stringify(api.toJSON()));
                           } catch { /* storage may be unavailable (private mode) — layout just won't persist */ }
                           manager.notifyChanged();
                         });
                         const stored = storedArrangement(key, panels);
                         if (stored) {
                           try {
                             api.fromJSON(stored as Parameters<DockviewApi['fromJSON']>[0]);
                           } catch {
                             // a HALF-restored grid keeps the panels it got to — rebuilding over
                             // them collides on ids, so the fallback starts from a clean grid
                             api.clear();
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
