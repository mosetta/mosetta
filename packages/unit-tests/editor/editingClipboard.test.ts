// The clipboard envelope is a TRUST BOUNDARY: any program can write text/plain, and the marker
// only says "shaped like ours". What these pins hold: whatever parseBlocks admits would also pass
// the server's zod on the next autosave — a paste must never brick the saving of the draft.
import { describe, expect, it } from 'vitest';
import { parseBlocks, serializeBlocks } from '../../editor/modules/content/editingClipboard';
import type { IModuleTreeNodeDoc } from '../../content/src/model';

const REF = '_ns_shop_t_component_n_card_v_0_0_1';
const node = (id: string, extra: Partial<IModuleTreeNodeDoc> = {}): IModuleTreeNodeDoc => ({
  id, reference: REF, children: [], ...extra,
});
const envelope = (blocks: unknown) => JSON.stringify({ distrojs: 'distrojs:blocks', version: 1, blocks });

describe('clipboard envelope: round trip and refusal of everything else', () => {
  it('what serialize writes, parse reads back — structure, slots, settings, ssr', () => {
    const blocks = [node('a', {
      settings: { title: 'x' },
      ssr: false,
      children: [node('b', { slot: 'footer', settings: { n: 1 } })],
    })];
    expect(parseBlocks(serializeBlocks(blocks))).toEqual(blocks);
  });

  it('anything that is not our envelope is not ours: junk, other JSON, wrong marker, empty blocks', () => {
    expect(parseBlocks('just some text')).toBeNull();
    expect(parseBlocks('{"foo": 1}')).toBeNull();
    expect(parseBlocks(JSON.stringify({ distrojs: 'distrojs:other', blocks: [node('a')] }))).toBeNull();
    expect(parseBlocks(envelope([]))).toBeNull();
    expect(parseBlocks(envelope('not-an-array'))).toBeNull();
  });

  it('the marker alone is not trust: a rotten node refuses the WHOLE paste', () => {
    // one valid block + one broken one → nothing arrives; half a structure would confuse more
    expect(parseBlocks(envelope([node('ok'), { id: 'x' }]))).toBeNull();
  });

  it('a reference that is not canonical is refused — the next autosave would be the one to fail', () => {
    expect(parseBlocks(envelope([{ id: 'a', reference: 'total nonsense', children: [] }]))).toBeNull();
    expect(parseBlocks(envelope([{ ...node('a'), children: [{ id: 'b', reference: 'nope', children: [] }] }])),
      'a nested child is held to the same bar').toBeNull();
  });

  it('typed fields or nothing: wrong shapes of slot, settings, ssr, children, id are refused', () => {
    expect(parseBlocks(envelope([{ ...node('a'), slot: 7 }]))).toBeNull();
    expect(parseBlocks(envelope([{ ...node('a'), slot: '' }]))).toBeNull();
    expect(parseBlocks(envelope([{ ...node('a'), settings: 'garbage' }]))).toBeNull();
    expect(parseBlocks(envelope([{ ...node('a'), settings: [1, 2] }]))).toBeNull();
    expect(parseBlocks(envelope([{ ...node('a'), ssr: 'yes' }]))).toBeNull();
    expect(parseBlocks(envelope([{ id: 'a', reference: REF, children: 'none' }]))).toBeNull();
    expect(parseBlocks(envelope([{ id: '', reference: REF, children: [] }]))).toBeNull();
    expect(parseBlocks(envelope([[node('a')]]))).toBeNull();
  });

  it('unknown keys never enter the page — the node is REBUILT from the known fields alone', () => {
    const smuggled = { ...node('a'), evil: 'payload', history: [{ fake: true }] };
    const parsed = parseBlocks(envelope([smuggled]))!;
    expect(parsed[0]).toEqual(node('a'));
    expect('evil' in parsed[0]).toBe(false);
    expect('history' in parsed[0]).toBe(false);
  });

  it('poison settings keys are dropped, honest settings values pass as-is', () => {
    const text = envelope([{ ...node('a'), settings: { ok: 1, ['__proto__']: { bad: true }, constructor: 'x' } }]);
    const parsed = parseBlocks(text)!;
    expect(parsed[0].settings).toEqual({ ok: 1 });
  });

  it('a depth bomb is refused before any walk downstream could blow the stack', () => {
    let deep: unknown = node('leaf');
    for (let i = 0; i < 100; i += 1) deep = { id: `n${i}`, reference: REF, children: [deep] };
    expect(parseBlocks(envelope([deep]))).toBeNull();
  });

  it('a node-count bomb is refused: nobody pastes thousands of blocks on purpose', () => {
    const flood = Array.from({ length: 2500 }, (_v, i) => node(`n${i}`));
    expect(parseBlocks(envelope(flood))).toBeNull();
  });

  it('sane depth and size pass untouched', () => {
    let nested: IModuleTreeNodeDoc = node('leaf');
    for (let i = 0; i < 20; i += 1) nested = node(`n${i}`, { children: [nested] });
    const parsed = parseBlocks(envelope([nested]));
    expect(parsed).not.toBeNull();
    expect(JSON.stringify(parsed)).toBe(JSON.stringify([nested]));
  });
});
