// The dock arrangement WIRE FORMAT: the compact query-parameter grammar the address bar carries.
// What is pinned is the contract other systems key on: component-tab ordinals survive verbatim
// (?canvas= entries reference `component:N` ids), the reference dictionary dedupes, sizes are
// percents with the last item as the remainder, and a hand-mangled address DEGRADES rather than
// explodes — a bad tab is dropped, a hollow string parses to null (the default layout's cue).
import { describe, expect, it } from 'vitest';
import {
  IArrangement,
  TArrangedNode,
  parseArrangement,
  serializeArrangement,
} from '../../ui/src/dockArrangement';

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
    expect(serializeArrangement(WORKBENCH))
      .toBe('20:(60:tree,palette),56:1*0~2*0!,settings;_ns_x_t_component_n_canvas_v_0_0_1');
  });

  it('round-trips: parse(serialize(x)) keeps structure, ids, references and the active mark', () => {
    const wire = serializeArrangement(WORKBENCH)!;
    const back = parseArrangement(wire)!;
    expect(back.horizontal).toBe(true);
    expect(back.items).toHaveLength(3);
    const [left, center, right] = back.items;
    expect(left.kind).toBe('branch');
    expect(left.sizePercent).toBe(20);
    expect(center.kind).toBe('group');
    if (center.kind !== 'group') return;
    // the ORDINALS came back verbatim — ?canvas= keys on these ids
    expect(center.tabs.map((tab) => tab.id)).toEqual(['component:1', 'component:2']);
    expect(center.tabs[0].reference).toBe('_ns_x_t_component_n_canvas_v_0_0_1');
    expect(center.tabs[1].active).toBe(true);
    expect(right.kind).toBe('group');
    // and a re-serialization is byte-identical: the format is a fixed point
    expect(serializeArrangement(back)).toBe(wire);
  });

  it('the reference dictionary dedupes: two canvases, ONE dictionary entry', () => {
    const wire = serializeArrangement(WORKBENCH)!;
    expect(wire.split(';')).toHaveLength(2);
  });

  it('the last item of every branch is the remainder — it never carries a size', () => {
    const wire = serializeArrangement(WORKBENCH)!;
    expect(wire.includes('settings')).toBe(true);
    expect(wire.includes(':settings')).toBe(false);
    expect(wire.includes(':palette')).toBe(false);
  });

  it('items without a size split the remainder equally on the way back', () => {
    const back = parseArrangement('20:tree,palette,settings')!;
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
    const wire = serializeArrangement(rows)!;
    expect(wire).toBe('-30:tree,settings');
    expect(parseArrangement(wire)!.horizontal).toBe(false);
  });

  it('blank tabs are underscores, numbered on the way back', () => {
    const back = parseArrangement('tree,_~_')!;
    const group = back.items[1];
    if (group.kind !== 'group') throw new Error('expected a group');
    expect(group.tabs.map((tab) => tab.id)).toEqual(['empty:1', 'empty:2']);
    expect(serializeArrangement(back)).toBe('tree,_~_');
  });

  it('an empty arrangement serializes to null — the parameter should leave the address', () => {
    expect(serializeArrangement({ horizontal: true, items: [] })).toBe(null);
    expect(serializeArrangement({ horizontal: true, items: [{ kind: 'group', tabs: [] }] })).toBe(null);
  });

  it('a tab with an unencodable id or reference is dropped, not smuggled', () => {
    const wire = serializeArrangement({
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
    const back = parseArrangement('20:(tree),settings')!;
    expect(back.items[0].kind).toBe('group');
    expect(back.items[0].sizePercent).toBe(20);
  });

  describe('tolerance (the address bar is user-editable)', () => {
    it('a malformed tab is dropped, the rest of its group survives', () => {
      const back = parseArrangement('tree~99bogus~palette')!;
      expect(tabIdsOf(back.items[0])).toEqual(['tree', 'palette']);
    });

    it('a component tab pointing past the dictionary dissolves', () => {
      const back = parseArrangement('tree,1*5;_ns_x_t_component_n_canvas_v_0_0_1')!;
      expect(back.items).toHaveLength(1);
    });

    it('duplicate ids keep the FIRST occurrence — a grid cannot hold two tabs of one id', () => {
      const back = parseArrangement('tree,tree~palette')!;
      expect(back.items).toHaveLength(2);
      expect(tabIdsOf(back.items[1])).toEqual(['palette']);
    });

    it('hollow or broken strings parse to null — the cue to build the default layout', () => {
      expect(parseArrangement(null)).toBe(null);
      expect(parseArrangement('')).toBe(null);
      expect(parseArrangement('(((')).toBe(null);
      expect(parseArrangement('99bogus,!!')).toBe(null);
      expect(parseArrangement('tree;NOT A REFERENCE')).toBe(null);
    });
  });
});
