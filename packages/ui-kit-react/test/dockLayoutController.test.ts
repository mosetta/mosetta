import { describe, expect, it, vi } from 'vitest';
import { DiContainer } from '@mosetta/di';
import { DOCK_LAYOUT_TOKEN } from '@mosetta/ui';
import type { DockviewApi, DockviewPanelApi } from 'dockview-react';
import type { IDockPanel, IDockSettings } from '../tiles/dock/dockCommon';
import type { ISerializedGrid, ISerializedLeaf } from '../tiles/dock/dockGeometry';
import { PanelTabHandle, TabRowHandle } from '../tiles/dock/dockHandles';
import { DefaultDockLayout } from '../tiles/dock/dockLayoutController';

interface IFakeGroup {
  id: string;
  panels: IFakePanel[];
  activePanel: IFakePanel | undefined;
  width: number;
  api: { setSize: ReturnType<typeof vi.fn> };
}

interface IFakePanel {
  id: string;
  title: string;
  params: Record<string, unknown>;
  group: IFakeGroup;
  api: {
    id: string;
    isActive: boolean;
    setActive: ReturnType<typeof vi.fn>;
    setTitle: ReturnType<typeof vi.fn>;
    onDidActiveChange: ReturnType<typeof vi.fn>;
  };
}

/** Lightweight in-memory fake DockviewApi supporting panels, groups, splits, and grid geometry. */
function createFakeDockviewApi(): {
  api: DockviewApi;
  groups: IFakeGroup[];
  addCalls: any[];
  setGrid: (grid: ISerializedGrid) => void;
} {
  const groups: IFakeGroup[] = [];
  const addCalls: any[] = [];
  let activeGroup: IFakeGroup | undefined;
  let customGrid: ISerializedGrid | null = null;

  function makeGroup(id: string): IFakeGroup {
    const group: IFakeGroup = {
      id,
      panels: [],
      activePanel: undefined,
      width: 300,
      api: {
        setSize: vi.fn((size: { width?: number }) => {
          if (size.width !== undefined) group.width = size.width;
        }),
      },
    };
    groups.push(group);
    return group;
  }

  function findPanel(id: string): IFakePanel | undefined {
    for (const group of groups) {
      const found = group.panels.find((p) => p.id === id);
      if (found) return found;
    }
    return undefined;
  }

  function buildGrid(): ISerializedGrid {
    if (customGrid) return customGrid;
    const leaves: ISerializedLeaf[] = groups
      .filter((g) => g.panels.length > 0)
      .map((g) => ({
        type: 'leaf',
        size: g.width,
        data: {
          id: g.id,
          views: g.panels.map((p) => p.id),
          activeView: g.activePanel?.id ?? g.panels[0].id,
        },
      }));
    return {
      width: leaves.reduce((sum, l) => sum + (l.size ?? 0), 0),
      height: 600,
      orientation: 'HORIZONTAL',
      root: { type: 'branch', data: leaves, size: 1000 },
    };
  }

  const api = {
    get panels() {
      return groups.flatMap((g) => g.panels);
    },
    get activeGroup() {
      return activeGroup;
    },
    getPanel: vi.fn((id: string) => findPanel(id)),
    addPanel: vi.fn((opts: any) => {
      addCalls.push(opts);
      const pos = opts.position;
      let targetGroup: IFakeGroup | undefined;
      if (pos?.direction === 'within') {
        if (pos.referenceGroup) targetGroup = groups.find((g) => g.id === pos.referenceGroup);
        else if (pos.referencePanel) targetGroup = findPanel(pos.referencePanel)?.group;
      }
      if (!targetGroup) targetGroup = makeGroup(`g${groups.length + 1}`);
      if (opts.initialWidth) targetGroup.width = opts.initialWidth;

      const group = targetGroup;
      const panel: IFakePanel = {
        id: opts.id,
        title: opts.title ?? '',
        params: opts.params ?? {},
        group,
        api: {
          id: opts.id,
          isActive: !opts.inactive,
          setActive: vi.fn(() => {
            for (const sibling of group.panels) sibling.api.isActive = false;
            panel.api.isActive = true;
            group.activePanel = panel;
            activeGroup = group;
          }),
          setTitle: vi.fn((next: string) => {
            panel.title = next;
          }),
          onDidActiveChange: vi.fn(() => ({ dispose: vi.fn() })),
        },
      };
      targetGroup.panels.push(panel);
      if (!opts.inactive || !targetGroup.activePanel) {
        for (const sibling of targetGroup.panels) sibling.api.isActive = false;
        panel.api.isActive = true;
        targetGroup.activePanel = panel;
        activeGroup = targetGroup;
      }
      return panel;
    }),
    toJSON: vi.fn(() => ({ grid: buildGrid(), panels: {} })),
  } as unknown as DockviewApi;

  return {
    api,
    groups,
    addCalls,
    setGrid: (grid) => {
      customGrid = grid;
    },
  };
}

const SETTINGS: IDockSettings = {
  storageKey: 'workbench',
  emptyChild: 'c-empty',
  panels: [
    { id: 'canvas', child: 'c-canvas', title: 'Canvas', dock: 'center', onDemand: true },
    { id: 'tree', child: 'c-tree', title: 'Tree', dock: 'left', onDemand: true },
    { id: 'palette', child: 'c-palette', title: 'Palette', dock: 'left', onDemand: true },
    { id: 'settings', child: 'c-settings', title: 'Settings', dock: 'right', onDemand: true },
    { id: 'pages', child: 'c-pages', title: 'Pages', dock: 'bottom' },
    { id: 'prefabs', child: 'c-prefabs', title: 'Prefabs', dock: 'bottom', tabWith: 'pages' },
  ] satisfies IDockPanel[],
};

describe('DefaultDockLayout', () => {
  it('resolves from DI container and reports openable authored panels', () => {
    const di = new DiContainer();
    const layout = new DefaultDockLayout();
    expect(DefaultDockLayout.fromContainer(di)).toBeNull();
    di.registerValueOfToken(DOCK_LAYOUT_TOKEN, layout);
    expect(DefaultDockLayout.fromContainer(di)).toBe(layout);

    const { api } = createFakeDockviewApi();
    layout.attach(api, SETTINGS);
    expect(layout.openable().map((p) => p.id)).toEqual(['canvas', 'tree', 'palette', 'settings', 'pages', 'prefabs']);
  });

  it('opens authored panels, respects tabWith, and activates already-open tabs', () => {
    const { api, addCalls } = createFakeDockviewApi();
    const layout = new DefaultDockLayout();
    layout.attach(api, SETTINGS);

    layout.open('pages');
    layout.open('prefabs');
    expect(addCalls[1]).toMatchObject({
      id: 'prefabs',
      position: { referencePanel: 'pages', direction: 'within' },
    });

    // Opening an already-open panel activates it without duplicating.
    layout.open('pages');
    expect(addCalls).toHaveLength(2);
    expect(api.getPanel('pages')!.api.setActive).toHaveBeenCalled();
  });

  it('opens component tabs with dedupe, fresh option, and beside group targeting', () => {
    const { api, groups } = createFakeDockviewApi();
    const layout = new DefaultDockLayout();
    layout.attach(api, SETTINGS);
    layout.open('pages');
    layout.open('settings');

    const firstId = layout.openComponent({ reference: 'ref-a', title: 'Comp A', settings: { x: 1 } });
    expect(firstId).toBe('component:1');
    // Dedupe activates existing tab instead of creating another.
    expect(layout.openComponent({ reference: 'ref-a', title: 'Comp A' })).toBe('component:1');

    // Fresh opens a second tab beside a named panel's group.
    const secondId = layout.openComponent({ reference: 'ref-a', title: 'Comp A2' }, { fresh: true, beside: 'pages' });
    expect(secondId).toBe('component:2');
    expect(groups[0].panels.map((p) => p.id)).toContain('component:2');
  });

  it('exposes tabs with declaredRefs, merged meta, front flag, and notifies listeners', () => {
    const { api } = createFakeDockviewApi();
    const layout = new DefaultDockLayout();
    layout.attach(api, SETTINGS);
    layout.declareRefs(new Map([['pages', 'ref-pages']]));
    layout.open('pages');
    layout.mergeMeta('pages', { draftId: 'd1' });
    layout.mergeMeta('pages', { dirty: true });
    layout.rename('pages', 'Site Pages');

    expect(layout.tabs()).toEqual([
      { id: 'pages', title: 'Site Pages', reference: 'ref-pages', meta: { draftId: 'd1', dirty: true }, front: true },
    ]);

    const listener = vi.fn();
    const unsubscribe = layout.onDidChange(listener);
    layout.notifyChanged();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    layout.notifyChanged();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('arranges primary beside widest group, stacks side companions, and skips activating same-group companions', () => {
    const { api, groups, addCalls, setGrid } = createFakeDockviewApi();
    const layout = new DefaultDockLayout();
    layout.attach(api, SETTINGS);
    layout.open('pages');

    // Provide explicit geometry: pages on left (0..400), canvas added right (400..1000).
    let stage = 0;
    const origToJson = api.toJSON as ReturnType<typeof vi.fn>;
    origToJson.mockImplementation(() => {
      stage += 1;
      if (stage === 1) {
        return {
          grid: {
            width: 1000,
            height: 600,
            orientation: 'HORIZONTAL',
            root: { type: 'branch', data: [{ type: 'leaf', size: 1000, data: { id: 'g1', views: ['pages'], activeView: 'pages' } }] },
          },
        };
      }
      return {
        grid: {
          width: 1000,
          height: 600,
          orientation: 'HORIZONTAL',
          root: {
            type: 'branch',
            data: [
              { type: 'leaf', size: 300, data: { id: 'g1', views: ['pages', ...(api.getPanel('tree') ? ['tree'] : [])], activeView: 'pages' } },
              { type: 'leaf', size: 700, data: { id: 'g2', views: ['canvas'], activeView: 'canvas' } },
            ],
          },
        },
      };
    });

    layout.arrange({ id: 'canvas' }, [{ id: 'tree' }, { id: 'palette' }, { id: 'settings' }]);

    expect(addCalls.map((c) => c.id)).toEqual(['pages', 'canvas', 'tree', 'palette', 'settings']);
    expect(addCalls[1].position).toEqual({ referencePanel: 'pages', direction: 'right' });
    expect(addCalls[2].position).toEqual({ referencePanel: 'pages', direction: 'within' });
    expect(addCalls[3].position).toEqual({ referencePanel: 'pages', direction: 'below' });
    expect(addCalls[4].position).toEqual({ referencePanel: 'canvas', direction: 'right' });
    // Fresh arrange normalizes left side width to 280.
    expect(groups[0].api.setSize).toHaveBeenCalledWith({ width: 280 });

    // Conflict rule: arranging around pages must NOT activate tree (same group g1).
    setGrid({
      width: 1000,
      height: 600,
      orientation: 'HORIZONTAL',
      root: { type: 'branch', data: [{ type: 'leaf', size: 1000, data: { id: 'g1', views: ['pages', 'tree'], activeView: 'pages' } }] },
    });
    const treeSetActive = api.getPanel('tree')!.api.setActive as ReturnType<typeof vi.fn>;
    treeSetActive.mockClear();
    layout.arrange({ id: 'pages' }, [{ id: 'tree' }]);
    expect(treeSetActive).not.toHaveBeenCalled();
  });

  it('delegates PanelTabHandle and TabRowHandle operations cleanly', () => {
    const { api, groups } = createFakeDockviewApi();
    const layout = new DefaultDockLayout();
    layout.attach(api, SETTINGS);
    layout.open('pages');

    const activeListeners: Array<(ev: { isActive: boolean }) => void> = [];
    const disposeSpy = vi.fn();
    const panelApi = {
      id: 'pages',
      isActive: true,
      setTitle: vi.fn(),
      onDidActiveChange: vi.fn((cb: (ev: { isActive: boolean }) => void) => {
        activeListeners.push(cb);
        return { dispose: disposeSpy };
      }),
    } as unknown as DockviewPanelApi;

    const tabHandle = new PanelTabHandle(panelApi, layout);
    expect(tabHandle.id).toBe('pages');
    expect(tabHandle.front()).toBe(true);
    tabHandle.rename('Renamed');
    expect(panelApi.setTitle).toHaveBeenCalledWith('Renamed');
    tabHandle.setMeta({ key: 'val' });
    expect(layout.tabs()[0].meta).toEqual({ key: 'val' });

    const onAct = vi.fn();
    const off = tabHandle.onDidActivate(onAct);
    activeListeners[0]({ isActive: false });
    expect(onAct).not.toHaveBeenCalled();
    activeListeners[0]({ isActive: true });
    expect(onAct).toHaveBeenCalledTimes(1);
    off();
    expect(disposeSpy).toHaveBeenCalledTimes(1);

    const rowHandle = new TabRowHandle(layout, groups[0].id);
    rowHandle.openHere('settings');
    expect(groups[0].panels.map((p) => p.id)).toContain('settings');
    rowHandle.openEmpty();
    expect(groups[0].panels.map((p) => p.id)).toContain('empty:1');
  });
});
