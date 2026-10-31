// A page draft's blocks from drafts: the rules the block version menu reads and writes.
import { describe, expect, it } from 'vitest';
import { draftOfBlock, draftsOfBlock, withBlockDraft } from '../../editor/tiles/canvas/blockDrafts';

const button = '_ns_acme_t_component_n_button_v_0_0_4';
const card = '_ns_acme_t_component_n_card_v_0_0_4';
const draft = (n: number, blocks: string[]) => ({ n, version: `0.0.${4 + n}`, at: '2026-10-31T00:00:00Z', blocks });

describe('block drafts', () => {
  it('a block\'s drafts are its palette\'s drafts that hold it, newest first', () => {
    const palettes = [{ palette: 'acme', drafts: [draft(3, ['button']), draft(2, ['card']), draft(1, ['button', 'card'])] }];
    expect(draftsOfBlock(palettes, button).map((d) => d.n)).toEqual([3, 1]);
    expect(draftsOfBlock(palettes, '_ns_other_t_component_n_button_v_0_0_1')).toEqual([]);
    expect(draftsOfBlock(palettes, '_ns_acme_t_prefab_n_button_v_live'), 'a prefab has no drafts').toEqual([]);
  });

  it('reads a block\'s own rule before its palette\'s whole draft', () => {
    expect(draftOfBlock(undefined, button)).toBeNull();
    expect(draftOfBlock('acme.button:3', button)).toBe(3);
    expect(draftOfBlock('acme.button:3', card)).toBeNull();
    expect(draftOfBlock('acme:2,acme.button:3', card)).toBe(2);
    expect(draftOfBlock('acme:2,acme.button:3', button)).toBe(3);
  });

  it('writes one rule a block, in the one spelling; the released version is no rule', () => {
    expect(withBlockDraft(undefined, button, 3)).toBe('acme.button:3');
    expect(withBlockDraft('acme.button:3', card, 1)).toBe('acme.button:3,acme.card:1');
    expect(withBlockDraft('acme.button:3,acme.card:1', button, 5)).toBe('acme.button:5,acme.card:1');
    expect(withBlockDraft('acme.button:3', button, null)).toBeNull();
    expect(withBlockDraft('acme.button:3,acme.card:1', card, null)).toBe('acme.button:3');
    expect(withBlockDraft('acme.button:3', '_ns_acme_t_prefab_n_hero_v_live', 2), 'not a block: unchanged').toBe('acme.button:3');
  });
});
