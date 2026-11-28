// The dock arrangement WIRE FORMAT: the compact query-parameter grammar the address bar carries.
import { describe, expect, it } from 'vitest';
import {
  DockArrangementCodec,
  IArrangement,
  TArrangedNode,
  parseArrangement,
  serializeArrangement,
} from '../src/dockArrangement';

function tabIdsOf(node: TArrangedNode): string[] {
  if (node.kind !== 'group') throw new Error('expected a group');
  return node.tabs.map((tab) => tab.id);
}

const WORKBENCH: IArrangement = {
  horizontal: true,
  items: [
    {
      kind: 'branch',
      sizePercent: 20,
      items: [
        { kind: 'group', sizePercent: 60, tabs: [{ id: 'tree' }] },
        { kind: 'group', sizePercent: 40, tabs: [{ id: 'palette' }] },
      ],
    },
    {
      kind: 'group',
      sizePercent: 56,
      tabs: [
        { id: 'component:1', reference: '_ns_x_t_component_n_canvas_v_0_0_1' },
        { id: 'component:2', reference: '_ns_x_t_component_n_canvas_v_0_0_1', active: true },
      ],
    },
    { kind: 'group', sizePercent: 24, tabs: [{ id: 'settings' }] },
  ],
};

describe('dock arrangement wire format', () => {
  it('serializes the workbench shape compactly — and the string is the documented grammar', () => {
    expect(DockArrangementCodec.serialize(WORKBENCH))
      .toBe('20:(60:tree,palette),56:1*0~2*0!,settings;_ns_x_t_component_n_canvas_v_0_0_1');
    expect(serializeArrangement(WORKBENCH)).toBe(DockArrangementCodec.serialize(WORKBENCH));
  });

  it('round-trips: parse(serialize(x)) keeps structure, ids, references and the active mark', () => {
    const wire = DockArrangementCodec.serialize(WORKBENCH)!;
    const back = DockArrangementCodec.parse(wire)!;
    expect(back.horizontal).toBe(true);
    expect(back.items).toHaveLength(3);
    const [left, center, right] = back.items;
    expect(left.kind).toBe('branch');
    expect(left.sizePercent).toBe(20);
    expect(center.kind).toBe('group');
    if (center.kind !== 'group') return;
    expect(center.tabs.map((tab) => tab.id)).toEqual(['component:1', 'component:2']);
    expect(center.tabs[0].reference).toBe('_ns_x_t_component_n_canvas_v_0_0_1');
    expect(center.tabs[1].active).toBe(true);
    expect(right.kind).toBe('group');
    expect(DockArrangementCodec.serialize(back)).toBe(wire);
    expect(parseArrangement(wire)).toEqual(back);
  });

  it('the reference dictionary dedupes: two canvases, ONE dictionary entry', () => {
    const wire = DockArrangementCodec.serialize(WORKBENCH)!;
    expect(wire.split(';')).toHaveLength(2);
  });

  it('the last item of every branch is the remainder — it never carries a size', () => {
    const wire = DockArrangementCodec.serialize(WORKBENCH)!;
    expect(wire.includes('settings')).toBe(true);
    expect(wire.includes(':settings')).toBe(false);
    expect(wire.includes(':palette')).toBe(false);
  });

  it('items without a size split the remainder equally on the way back', () => {
    const back = DockArrangementCodec.parse('20:tree,palette,settings')!;
    expect(back.items.map((item) => item.sizePercent)).toEqual([20, undefined, undefined]);
  });

  it('a vertical root rides the leading dash', () => {
    const rows: IArrangement = {
      horizontal: false,
      items: [
        { kind: 'group', sizePercent: 30, tabs: [{ id: 'tree' }] },
        { kind: 'group', sizePercent: 70, tabs: [{ id: 'settings' }] },
      ],
    };
    const wire = DockArrangementCodec.serialize(rows)!;
    expect(wire).toBe('-30:tree,settings');
    expect(DockArrangementCodec.parse(wire)!.horizontal).toBe(false);
  });

  it('blank tabs are underscores, numbered on the way back', () => {
    const back = DockArrangementCodec.parse('tree,_~_')!;
    const group = back.items[1];
    if (group.kind !== 'group') throw new Error('expected a group');
    expect(group.tabs.map((tab) => tab.id)).toEqual(['empty:1', 'empty:2']);
    expect(DockArrangementCodec.serialize(back)).toBe('tree,_~_');
  });

  it('an empty arrangement serializes to null — the parameter should leave the address', () => {
    expect(DockArrangementCodec.serialize({ horizontal: true, items: [] })).toBe(null);
    expect(DockArrangementCodec.serialize({ horizontal: true, items: [{ kind: 'group', tabs: [] }] })).toBe(null);
  });

  it('a tab with an unencodable id or reference is dropped, not smuggled', () => {
    const wire = DockArrangementCodec.serialize({
      horizontal: true,
      items: [{
        kind: 'group',
        tabs: [
          { id: 'tree' },
          { id: 'weird id!' },
          { id: 'component:1', reference: 'has spaces' },
        ],
      }],
    });
    expect(wire).toBe('tree');
  });

  it('a one-item wrapper is no branch — the item takes its place and its size', () => {
    const back = DockArrangementCodec.parse('20:(tree),settings')!;
    expect(back.items[0].kind).toBe('group');
    expect(back.items[0].sizePercent).toBe(20);
  });

  describe('tolerance (the address bar is user-editable)', () => {
    it('a malformed tab is dropped, the rest of its group survives', () => {
      const back = DockArrangementCodec.parse('tree~99bogus~palette')!;
      expect(tabIdsOf(back.items[0])).toEqual(['tree', 'palette']);
    });

    it('a component tab pointing past the dictionary dissolves', () => {
      const back = DockArrangementCodec.parse('tree,1*5;_ns_x_t_component_n_canvas_v_0_0_1')!;
      expect(back.items).toHaveLength(1);
    });

    it('duplicate ids keep the FIRST occurrence — a grid cannot hold two tabs of one id', () => {
      const back = DockArrangementCodec.parse('tree,tree~palette')!;
      expect(back.items).toHaveLength(2);
      expect(tabIdsOf(back.items[1])).toEqual(['palette']);
    });

    it('hollow or broken strings parse to null — the cue to build the default layout', () => {
      expect(DockArrangementCodec.parse(null)).toBe(null);
      expect(DockArrangementCodec.parse('')).toBe(null);
      expect(DockArrangementCodec.parse('(((')).toBe(null);
      expect(DockArrangementCodec.parse('99bogus,!!')).toBe(null);
      expect(DockArrangementCodec.parse('tree;NOT A REFERENCE')).toBe(null);
    });
  });
});
