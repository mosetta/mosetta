// Dock layout controller implementing @mosetta/ui's DockLayout DI contract over dockview-react.
import type { DiContainer } from '@mosetta/di';
import {
  COMPONENT_TAB_PREFIX,
  DockLayout,
  DOCK_LAYOUT_TOKEN,
  EMPTY_TAB_PREFIX,
  IDockComponent,
  IDockOpenOptions,
  IDockOpenable,
  IDockTabInfo,
  IDockWant,
} from '@mosetta/ui';
import type { DockviewApi, IDockviewPanel } from 'dockview-react';
import type { IDockPanel, IDockSettings } from './dockCommon';
import {
  DOCK_DIRECTION,
  DOCK_SIDE_SIZE,
  DockGridGeometry,
  IDockPanelSize,
  IPanelParams,
  ISerializedGrid,
  TDockDirection,
} from './dockGeometry';

interface IPanelPosition {
  readonly referencePanel?: string;
  readonly referenceGroup?: string;
  readonly direction: TDockDirection;
}

interface IAddWantedOptions {
  readonly position?: IPanelPosition;
  readonly size?: IDockPanelSize;
}

interface ISidePlacementRequest {
  readonly want: IDockWant;
  readonly primaryId: string;
  readonly side: 'left' | 'right';
  readonly rank: number;
}

/**
 * The dock's layout controller: proxies the dockview API attached on mount. One instance lives
 * per realm and re-attaches on re-mount so resolved DI references stay live.
 */
export class DefaultDockLayout extends DockLayout {
  private api: DockviewApi | null = null;

  private panelSet: readonly IDockPanel[] = [];

  private emptyChild: string | undefined;

  /** Authored panels' root references (read from child entries) for find-by-reference lookups. */
  private declaredRefs = new Map<string, string>();

  private readonly tabMeta = new Map<string, Record<string, unknown>>();

  private readonly changeListeners = new Set<() => void>();

  static fromContainer(di: DiContainer): DefaultDockLayout | null {
    const registered = di.hasByToken(DOCK_LAYOUT_TOKEN) ? di.getByToken(DOCK_LAYOUT_TOKEN) : null;
    return registered instanceof DefaultDockLayout ? registered : null;
  }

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
    if (!this.api) return;
    const { panel, fresh } = this.ensurePrimaryPanel(primary);
    if (!panel) return;
    const sideSeen = new Map<string, number>();
    for (const want of companions) this.placeCompanion(want, panel, sideSeen);
    panel.api.setActive();
    // Fresh builds normalize 50/50 split defaults into workspace proportions; re-arranges keep user widths.
    if (fresh) this.normalizeSideWidths(panel.id);
  }

  activate(tabId: string): void {
    this.api?.getPanel(tabId)?.api.setActive();
  }

  rename(tabId: string, title: string): void {
    this.api?.getPanel(tabId)?.api.setTitle(title);
  }

  tabs(): IDockTabInfo[] {
    return (this.api?.panels ?? []).map((panel) => {
      const params = (panel.params ?? {}) as IPanelParams;
      const reference = params.reference ?? this.declaredRefs.get(panel.id);
      return {
        id: panel.id,
        title: panel.title ?? '',
        ...(reference ? { reference } : {}),
        meta: this.tabMeta.get(panel.id) ?? {},
        front: panel.group.activePanel?.id === panel.id,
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

  notifyChanged(): void {
    for (const listener of this.changeListeners) listener();
  }

  openInGroup(groupId: string, id: string): void {
    if (!this.api) return;
    const open = this.api.getPanel(id);
    if (open) {
      open.api.setActive();
      return;
    }
    const wanted = this.panelSet.find((panel) => panel.id === id);
    if (wanted) this.addAuthoredPanel(wanted, { position: { referenceGroup: groupId, direction: 'within' } });
  }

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

  private addAuthoredPanel(panel: IDockPanel, options?: IAddWantedOptions): void {
    this.api!.addPanel({
      id: panel.id,
      component: 'content',
      title: panel.title,
      params: { child: panel.child },
      ...(options?.size ?? {}),
      ...(options?.position ? { position: options.position } : {}),
    });
  }

  private focusAuthored(id: string): void {
    const api = this.api!;
    const open = api.getPanel(id);
    if (open) {
      open.api.setActive();
      return;
    }
    const wanted = this.panelSet.find((panel) => panel.id === id);
    if (!wanted) return;
    if (wanted.tabWith && api.getPanel(wanted.tabWith)) {
      this.addAuthoredPanel(wanted, { position: { referencePanel: wanted.tabWith, direction: 'within' } });
      return;
    }
    const reference = api.panels[0]?.id;
    this.addAuthoredPanel(wanted, {
      size: DOCK_SIDE_SIZE[wanted.dock],
      position: reference ? { referencePanel: reference, direction: DOCK_DIRECTION[wanted.dock] } : undefined,
    });
  }

  private openTabOf(want: IDockWant): IDockTabInfo | null {
    const all = this.tabs();
    return (want.id ? all.find((tab) => tab.id === want.id) : undefined)
      ?? (want.reference ? all.find((tab) => tab.reference === want.reference) : undefined)
      ?? null;
  }

  private addWanted(want: IDockWant, options?: IAddWantedOptions): void {
    const authored = want.id ? this.panelSet.find((panel) => panel.id === want.id) : undefined;
    if (authored) {
      this.addAuthoredPanel(authored, options);
      return;
    }
    if (!want.reference) return;
    this.api!.addPanel({
      id: this.freeId(COMPONENT_TAB_PREFIX),
      component: 'content',
      title: want.title ?? want.reference,
      params: { reference: want.reference, ...(want.settings ? { settings: want.settings } : {}) },
      ...(options?.size ?? {}),
      ...(options?.position ? { position: options.position } : {}),
    });
  }

  private currentGrid(): ISerializedGrid {
    return this.api!.toJSON().grid as unknown as ISerializedGrid;
  }

  private ensurePrimaryPanel(primaryWant: IDockWant): { panel: IDockviewPanel | null; fresh: boolean } {
    const api = this.api!;
    let primaryTab = this.openTabOf(primaryWant);
    const fresh = primaryTab === null;
    if (!primaryTab) {
      const widest = DockGridGeometry.widestBox(DockGridGeometry.leafBoxesOf(this.currentGrid()));
      const reference = widest ? DockGridGeometry.refViewOf(widest.leaf) : undefined;
      this.addWanted(primaryWant, reference ? { position: { referencePanel: reference, direction: 'right' } } : undefined);
      primaryTab = this.openTabOf(primaryWant);
    }
    return { panel: primaryTab ? (api.getPanel(primaryTab.id) ?? null) : null, fresh };
  }

  private placeCompanion(want: IDockWant, primary: IDockviewPanel, sideSeen: Map<string, number>): void {
    const openTab = this.openTabOf(want);
    if (openTab) {
      const open = this.api!.getPanel(openTab.id);
      // Do not activate a tab sharing the primary's group — that would cover the primary.
      if (open && open.group.id !== primary.group.id) open.api.setActive();
      return;
    }
    const side = want.dock ?? this.panelSet.find((panel) => panel.id === want.id)?.dock ?? 'left';
    if (side === 'center' || side === 'bottom') {
      if (want.id) this.focusAuthored(want.id);
      else this.addWanted(want, { position: { referenceGroup: primary.group.id, direction: 'within' } });
      return;
    }
    const rank = sideSeen.get(side) ?? 0;
    sideSeen.set(side, rank + 1);
    this.placeSideCompanion({ want, primaryId: primary.id, side, rank });
  }

  private placeSideCompanion(request: ISidePlacementRequest): void {
    const boxes = DockGridGeometry.leafBoxesOf(this.currentGrid());
    const neighbours = DockGridGeometry.sideNeighbours(boxes, request.primaryId, request.side);
    const extremes = DockGridGeometry.verticalExtremes(neighbours);
    if (!extremes) {
      this.addWanted(request.want, {
        position: { referencePanel: request.primaryId, direction: DOCK_DIRECTION[request.side] },
        size: DOCK_SIDE_SIZE[request.side],
      });
      return;
    }
    const target = request.rank === 0 ? extremes.topmost.leaf : extremes.bottommost.leaf;
    const direction: TDockDirection = request.rank > 0 && neighbours.length === 1 ? 'below' : 'within';
    this.addWanted(request.want, { position: { referencePanel: DockGridGeometry.refViewOf(target), direction } });
  }

  private normalizeSideWidths(primaryId: string): void {
    const api = this.api!;
    const boxes = DockGridGeometry.leafBoxesOf(this.currentGrid());
    for (const side of ['left', 'right'] as const) {
      const width = DOCK_SIDE_SIZE[side]?.initialWidth;
      if (!width) continue;
      for (const neighbour of DockGridGeometry.sideNeighbours(boxes, primaryId, side)) {
        api.getPanel(DockGridGeometry.refViewOf(neighbour.leaf))?.group.api.setSize({ width });
      }
    }
  }
}
