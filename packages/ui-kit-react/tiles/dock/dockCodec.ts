// Wire-format codec between dockview's serialized grid and @mosetta/ui's compact arrangement,
// plus the first-visit default panel layout builder.
import {
  COMPONENT_TAB_PREFIX,
  EMPTY_TAB_PREFIX,
  IArrangedGroup,
  IArrangedTab,
  IArrangement,
  TArrangedNode,
} from '@mosetta/ui';
import type { DockviewApi } from 'dockview-react';
import type { IDockPanel, TDockPosition } from './dockCommon';
import {
  DOCK_DIRECTION,
  DOCK_SIDE_SIZE,
  IPanelParams,
  ISerializedBranch,
  ISerializedDock,
  ISerializedLeaf,
  TSerializedNode,
} from './dockGeometry';

export interface IDockviewPanelSpec {
  readonly id: string;
  readonly contentComponent: string;
  readonly title: string;
  readonly params: IPanelParams;
}

export interface IDockviewGridJson {
  readonly grid: {
    readonly root: ISerializedBranch;
    readonly width: number;
    readonly height: number;
    readonly orientation: 'HORIZONTAL' | 'VERTICAL';
  };
  readonly panels: Record<string, IDockviewPanelSpec>;
}

export interface IDockResolveContext {
  readonly panels: readonly IDockPanel[];
  readonly emptyChild?: string;
}

interface IBranchBounds {
  readonly horizontal: boolean;
  readonly width: number;
  readonly height: number;
}

interface IBuildState {
  readonly panelsOut: Record<string, IDockviewPanelSpec>;
  readonly context: IDockResolveContext;
  groupSeq: number;
}

/** Nominal extent for restored grids — dockview rescales proportionally to the real container. */
const NOMINAL_EXTENT = 1000;

/**
 * Bidirectional codec between dockview's serialized grid and `@mosetta/ui`'s compact arrangement,
 * plus the first-visit default layout builder.
 */
export class DockArrangementCodec {
  /** Strips embedding prefab prefixes (`<node>/<id>`) so children match their authored local id. */
  static localIdOf(id: string): string {
    return id.slice(id.lastIndexOf('/') + 1);
  }

  /** Converts a serialized dockview grid into the neutral arrangement model with integer percents. */
  static toArrangement(dock: ISerializedDock): IArrangement {
    const panelsMap = dock.panels ?? {};
    const root = dock.grid.root;
    const rootChildren = root.type === 'branch' ? root.data : [root];
    return {
      horizontal: String(dock.grid.orientation) === 'HORIZONTAL',
      items: DockArrangementCodec.serializeItems(rootChildren, panelsMap),
    };
  }

  /**
   * Resolves a neutral arrangement back into dockview's `fromJSON` grid payload against the
   * authored panel set. Unknown authored tabs dissolve; returns `null` when nothing survives.
   */
  static toDockviewJson(arrangement: IArrangement, context: IDockResolveContext): IDockviewGridJson | null {
    const panelsOut: Record<string, IDockviewPanelSpec> = {};
    const state: IBuildState = { panelsOut, groupSeq: 0, context };
    const data = DockArrangementCodec.buildItems(
      arrangement.items,
      { horizontal: arrangement.horizontal, width: NOMINAL_EXTENT, height: NOMINAL_EXTENT },
      state,
    );
    if (data.length === 0) return null;
    return {
      grid: {
        root: { type: 'branch', data, size: NOMINAL_EXTENT },
        width: NOMINAL_EXTENT,
        height: NOMINAL_EXTENT,
        orientation: arrangement.horizontal ? 'HORIZONTAL' : 'VERTICAL',
      },
      panels: panelsOut,
    };
  }

  /** Builds the first-visit layout from non-onDemand authored panels on an empty dockview grid. */
  static buildDefaultLayout(api: Pick<DockviewApi, 'addPanel' | 'getPanel'>, panels: readonly IDockPanel[]): void {
    const visible = panels.filter((panel) => !panel.onDemand);
    const anchor = visible.find((panel) => panel.dock === 'center') ?? visible[0];
    if (!anchor) return;
    api.addPanel({ id: anchor.id, component: 'content', title: anchor.title, params: { child: anchor.child } });
    const sideAnchor: Partial<Record<TDockPosition, string>> = {};
    for (const panel of visible) {
      if (panel === anchor) continue;
      if (panel.tabWith && api.getPanel(panel.tabWith)) {
        api.addPanel({
          id: panel.id,
          component: 'content',
          title: panel.title,
          params: { child: panel.child },
          inactive: true,
          position: { referencePanel: panel.tabWith, direction: 'within' },
        });
        continue;
      }
      const existing = panel.dock === 'center' ? anchor.id : sideAnchor[panel.dock];
      api.addPanel({
        id: panel.id,
        component: 'content',
        title: panel.title,
        params: { child: panel.child },
        ...(existing ? {} : DOCK_SIDE_SIZE[panel.dock]),
        position: existing
          ? { referencePanel: existing, direction: panel.dock === 'bottom' ? 'right' : 'below' }
          : { referencePanel: anchor.id, direction: DOCK_DIRECTION[panel.dock] },
      });
      if (!existing) sideAnchor[panel.dock] = panel.id;
    }
  }

  private static serializeItems(
    children: readonly TSerializedNode[],
    panelsMap: Readonly<Record<string, { readonly params?: IPanelParams }>>,
  ): TArrangedNode[] {
    // Percents of the sibling total: headless jsdom measures 0, leaving sizes unset (equal shares).
    const total = children.reduce((sum, child) => sum + (child.size ?? 0), 0);
    return children.map((child) => {
      const node: TArrangedNode = child.type === 'leaf'
        ? {
          kind: 'group',
          tabs: child.data.views.map((id, index) => DockArrangementCodec.serializeTab(
            { id, index, activeView: child.data.activeView },
            panelsMap,
          )),
        }
        : { kind: 'branch', items: DockArrangementCodec.serializeItems(child.data, panelsMap) };
      const percent = total > 0 && child.size !== undefined ? Math.round((child.size / total) * 100) : undefined;
      return percent !== undefined && percent > 0 ? { ...node, sizePercent: percent } : node;
    });
  }

  private static serializeTab(
    tab: { readonly id: string; readonly index: number; readonly activeView: string | undefined },
    panelsMap: Readonly<Record<string, { readonly params?: IPanelParams }>>,
  ): IArrangedTab {
    const reference = panelsMap[tab.id]?.params?.reference;
    return {
      id: tab.id,
      ...(reference ? { reference } : {}),
      ...(tab.index > 0 && tab.id === tab.activeView ? { active: true } : {}),
    };
  }

  private static resolvePanel(tab: IArrangedTab, context: IDockResolveContext): IDockviewPanelSpec | null {
    if (tab.id.startsWith(COMPONENT_TAB_PREFIX)) {
      return tab.reference
        ? { id: tab.id, contentComponent: 'content', title: 'Tab', params: { reference: tab.reference } }
        : null;
    }
    if (tab.id.startsWith(EMPTY_TAB_PREFIX)) {
      return context.emptyChild
        ? { id: tab.id, contentComponent: 'content', title: 'New tab', params: { child: context.emptyChild } }
        : null;
    }
    const authored = context.panels.find((panel) => panel.id === tab.id);
    return authored
      ? { id: authored.id, contentComponent: 'content', title: authored.title, params: { child: authored.child } }
      : null;
  }

  private static buildLeaf(group: IArrangedGroup, size: number, state: IBuildState): ISerializedLeaf | null {
    const views: string[] = [];
    let activeView: string | undefined;
    for (const tab of group.tabs) {
      const panel = DockArrangementCodec.resolvePanel(tab, state.context);
      if (!panel) continue;
      state.panelsOut[panel.id] = panel;
      views.push(panel.id);
      if (tab.active) activeView = panel.id;
    }
    if (views.length === 0) return null;
    state.groupSeq += 1;
    return { type: 'leaf', size, data: { views, activeView: activeView ?? views[0], id: String(state.groupSeq) } };
  }

  /** Declared percents normalized into fractions so hand-edited sums still fill the extent. */
  private static normalizeFractions(items: readonly TArrangedNode[]): number[] {
    const declared = items.flatMap((item) => (item.sizePercent === undefined ? [] : [item.sizePercent]));
    const claimed = declared.reduce((sum, value) => sum + value, 0);
    const loose = items.length - declared.length;
    const remainder = 100 - claimed;
    const fallback = loose === 0
      ? 0
      : (remainder > 0 ? remainder / loose : (declared.length > 0 ? claimed / declared.length : 1));
    const weights = items.map((item) => item.sizePercent ?? fallback);
    const total = weights.reduce((sum, value) => sum + value, 0) || 1;
    return weights.map((weight) => weight / total);
  }

  private static buildItems(
    items: readonly TArrangedNode[],
    bounds: IBranchBounds,
    state: IBuildState,
  ): TSerializedNode[] {
    const extent = bounds.horizontal ? bounds.width : bounds.height;
    const fractions = DockArrangementCodec.normalizeFractions(items);
    const nodes: TSerializedNode[] = [];
    items.forEach((item, index) => {
      const size = fractions[index] * extent;
      if (item.kind === 'group') {
        const leaf = DockArrangementCodec.buildLeaf(item, size, state);
        if (leaf) nodes.push(leaf);
        return;
      }
      const nextBounds: IBranchBounds = {
        horizontal: !bounds.horizontal,
        width: bounds.horizontal ? size : bounds.width,
        height: bounds.horizontal ? bounds.height : size,
      };
      const data = DockArrangementCodec.buildItems(item.items, nextBounds, state);
      if (data.length > 0) nodes.push({ type: 'branch', size, data });
    });
    return nodes;
  }
}
