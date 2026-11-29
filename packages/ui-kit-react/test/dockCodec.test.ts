import { describe, expect, it, vi } from 'vitest';
import { DockArrangementCodec as WireDockArrangementCodec } from '@mosetta/ui';
import type { IDockPanel } from '../tiles/dock/dockCommon';
import { DockArrangementCodec } from '../tiles/dock/dockCodec';
import { DockGridGeometry, type ISerializedDock, type ISerializedGrid } from '../tiles/dock/dockGeometry';

const SAMPLE_PANELS: IDockPanel[] = [
  { id: 'canvas', child: 'c-canvas', title: 'Canvas', dock: 'center' },
  { id: 'tree', child: 'c-tree', title: 'Tree', dock: 'left' },
  { id: 'palette', child: 'c-palette', title: 'Palette', dock: 'left' },
  { id: 'settings', child: 'c-settings', title: 'Settings', dock: 'right' },
  { id: 'pages', child: 'c-pages', title: 'Pages', dock: 'left', tabWith: 'tree' },
  { id: 'logs', child: 'c-logs', title: 'Logs', dock: 'bottom', onDemand: true },
];

describe('DockGridGeometry', () => {
  it('computes leaf boxes across alternating horizontal and vertical branches', () => {
    const grid: ISerializedGrid = {
      width: 1000,
      height: 600,
      orientation: 'HORIZONTAL',
      root: {
        type: 'branch',
        size: 1000,
        data: [
          {
            type: 'branch',
            size: 250,
            data: [
              { type: 'leaf', size: 360, data: { id: '1', views: ['tree', 'pages'], activeView: 'tree' } },
              { type: 'leaf', size: 240, data: { id: '2', views: ['palette'], activeView: 'palette' } },
            ],
          },
          { type: 'leaf', size: 500, data: { id: '3', views: ['canvas'], activeView: 'canvas' } },
          { type: 'leaf', size: 250, data: { id: '4', views: ['settings'], activeView: 'settings' } },
        ],
      },
    };

    const boxes = DockGridGeometry.leafBoxesOf(grid);
    expect(boxes).toHaveLength(4);
    expect(boxes.map((b) => ({ id: b.leaf.data.id, x: b.x, y: b.y, w: b.width, h: b.height }))).toEqual([
      { id: '1', x: 0, y: 0, w: 250, h: 360 },
      { id: '2', x: 0, y: 360, w: 250, h: 240 },
      { id: '3', x: 250, y: 0, w: 500, h: 600 },
      { id: '4', x: 750, y: 0, w: 250, h: 600 },
    ]);

    expect(DockGridGeometry.widestBox(boxes)?.leaf.data.id).toBe('3');
    const leftNeighbours = DockGridGeometry.sideNeighbours(boxes, 'canvas', 'left');
    expect(leftNeighbours.map((b) => b.leaf.data.id)).toEqual(['1', '2']);
    const rightNeighbours = DockGridGeometry.sideNeighbours(boxes, 'canvas', 'right');
    expect(rightNeighbours.map((b) => b.leaf.data.id)).toEqual(['4']);

    const extremes = DockGridGeometry.verticalExtremes(leftNeighbours);
    expect(extremes?.topmost.leaf.data.id).toBe('1');
    expect(extremes?.bottommost.leaf.data.id).toBe('2');
  });

  it('handles edge-epsilon tolerance, empty grids, and missing primary views', () => {
    const grid: ISerializedGrid = {
      width: 1000,
      height: 500,
      orientation: 'HORIZONTAL',
      root: {
        type: 'branch',
        data: [
          { type: 'leaf', size: 299.8, data: { id: '1', views: ['tree'] } },
          { type: 'leaf', size: 700.2, data: { id: '2', views: ['canvas'] } },
        ],
      },
    };
    const boxes = DockGridGeometry.leafBoxesOf(grid);
    expect(DockGridGeometry.sideNeighbours(boxes, 'canvas', 'left')).toHaveLength(1);
    expect(DockGridGeometry.sideNeighbours(boxes, 'missing', 'left')).toEqual([]);
    expect(DockGridGeometry.widestBox([])).toBeNull();
    expect(DockGridGeometry.verticalExtremes([])).toBeNull();
    expect(DockGridGeometry.refViewOf(boxes[0].leaf)).toBe('tree');
  });
});

describe('DockArrangementCodec', () => {
  it('strips prefab embedding prefixes via localIdOf', () => {
    expect(DockArrangementCodec.localIdOf('workbench/c-tree')).toBe('c-tree');
    expect(DockArrangementCodec.localIdOf('a/b/c-canvas')).toBe('c-canvas');
    expect(DockArrangementCodec.localIdOf('c-plain')).toBe('c-plain');
  });

  it('round-trips serialized dockview JSON through the compact URL grammar', () => {
    const dock: ISerializedDock = {
      grid: {
        width: 1000,
        height: 800,
        orientation: 'HORIZONTAL',
        root: {
          type: 'branch',
          size: 1000,
          data: [
            {
              type: 'branch',
              size: 200,
              data: [
                { type: 'leaf', size: 480, data: { id: '1', views: ['tree', 'pages'], activeView: 'pages' } },
                { type: 'leaf', size: 320, data: { id: '2', views: ['palette'], activeView: 'palette' } },
              ],
            },
            {
              type: 'leaf',
              size: 500,
              data: { id: '3', views: ['component:1', 'empty:1'], activeView: 'component:1' },
            },
            {
              type: 'leaf',
              size: 300,
              data: { id: '4', views: ['settings'], activeView: 'settings' },
            },
          ],
        },
      },
      panels: {
        'component:1': { params: { reference: '_ns_editor_t_component_n_canvas_v_0_0_1' } },
        'empty:1': { params: { child: 'c-empty' } },
      },
    };

    const arrangement = DockArrangementCodec.toArrangement(dock);
    const wire = WireDockArrangementCodec.serialize(arrangement);
    expect(wire).toBe('20:(60:tree~pages!,palette),50:1*0~_,settings;_ns_editor_t_component_n_canvas_v_0_0_1');

    const parsed = WireDockArrangementCodec.parse(wire);
    expect(parsed).not.toBeNull();
    const restored = DockArrangementCodec.toDockviewJson(parsed!, {
      panels: SAMPLE_PANELS,
      emptyChild: 'c-empty',
    });
    expect(restored).not.toBeNull();
    expect(restored!.grid.orientation).toBe('HORIZONTAL');
    expect(restored!.panels['tree']).toEqual({ id: 'tree', contentComponent: 'content', title: 'Tree', params: { child: 'c-tree' } });
    expect(restored!.panels['pages']).toEqual({ id: 'pages', contentComponent: 'content', title: 'Pages', params: { child: 'c-pages' } });
    expect(restored!.panels['component:1']).toEqual({
      id: 'component:1',
      contentComponent: 'content',
      title: 'Tab',
      params: { reference: '_ns_editor_t_component_n_canvas_v_0_0_1' },
    });
    expect(restored!.panels['empty:1']).toEqual({
      id: 'empty:1',
      contentComponent: 'content',
      title: 'New tab',
      params: { child: 'c-empty' },
    });
  });

  it('drops stale authored panels, dissolves emptied branches, and returns null when nothing survives', () => {
    const parsed = WireDockArrangementCodec.parse('30:ghost,70:canvas~missing')!;
    const restored = DockArrangementCodec.toDockviewJson(parsed, { panels: SAMPLE_PANELS });
    expect(restored).not.toBeNull();
    expect(Object.keys(restored!.panels)).toEqual(['canvas']);
    expect(restored!.grid.root.data).toHaveLength(1);

    const allStale = WireDockArrangementCodec.parse('ghost1,ghost2')!;
    expect(DockArrangementCodec.toDockviewJson(allStale, { panels: SAMPLE_PANELS })).toBeNull();
  });

  it('drops empty tabs when emptyChild is absent and handles hand-mangled percent sums', () => {
    const parsed = WireDockArrangementCodec.parse('80:canvas,80:settings,_')!;
    const restored = DockArrangementCodec.toDockviewJson(parsed, { panels: SAMPLE_PANELS });
    expect(restored).not.toBeNull();
    expect(Object.keys(restored!.panels)).toEqual(['canvas', 'settings']);
    const [first, second] = restored!.grid.root.data;
    expect(first.size).toBeGreaterThan(0);
    expect(second.size).toBeGreaterThan(0);
    expect(Math.round((first.size ?? 0) + (second.size ?? 0))).toBeLessThanOrEqual(1000);
  });

  it('omits sizePercent when dockview measures 0x0 (headless jsdom)', () => {
    const dock: ISerializedDock = {
      grid: {
        width: 0,
        height: 0,
        orientation: 'VERTICAL',
        root: {
          type: 'branch',
          size: 0,
          data: [
            { type: 'leaf', size: 0, data: { id: '1', views: ['canvas'] } },
            { type: 'leaf', size: 0, data: { id: '2', views: ['logs'] } },
          ],
        },
      },
    };
    const arrangement = DockArrangementCodec.toArrangement(dock);
    expect(arrangement.horizontal).toBe(false);
    expect(arrangement.items).toEqual([
      { kind: 'group', tabs: [{ id: 'canvas' }] },
      { kind: 'group', tabs: [{ id: 'logs' }] },
    ]);
  });

  it('builds default layout with center anchor, side splits, tabWith inactive, and skips onDemand', () => {
    const added: any[] = [];
    const openIds = new Set<string>();
    const api = {
      addPanel: vi.fn((opts: any) => {
        added.push(opts);
        openIds.add(opts.id);
        return {} as any;
      }),
      getPanel: vi.fn((id: string) => (openIds.has(id) ? ({ id } as any) : undefined)),
    };

    DockArrangementCodec.buildDefaultLayout(api, SAMPLE_PANELS);
    expect(added.map((p) => p.id)).toEqual(['canvas', 'tree', 'palette', 'settings', 'pages']);
    expect(added[0].position).toBeUndefined();
    expect(added[1].position).toEqual({ referencePanel: 'canvas', direction: 'left' });
    expect(added[1].initialWidth).toBe(280);
    expect(added[2].position).toEqual({ referencePanel: 'tree', direction: 'below' });
    expect(added[3].position).toEqual({ referencePanel: 'canvas', direction: 'right' });
    expect(added[3].initialWidth).toBe(320);
    expect(added[4]).toMatchObject({
      id: 'pages',
      inactive: true,
      position: { referencePanel: 'tree', direction: 'within' },
    });
  });
});
