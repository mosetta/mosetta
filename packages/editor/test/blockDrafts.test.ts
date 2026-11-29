// A page draft's blocks from drafts: the rules the block version menu reads and writes.
import { describe, expect, it } from 'vitest';
import { BlockDraftRules } from '../tiles/canvas/blockDrafts';

const button = '_ns_acme_t_component_n_button_v_0_0_4';
const card = '_ns_acme_t_component_n_card_v_0_0_4';
const draft = (id: string, channel: string, revision: number, blocks: string[]) => ({
  id,
  channel,
  revision,
  version: `0.0.${4 + revision}`,
  at: '2026-10-31T00:00:00Z',
  blocks,
});

describe('block drafts', () => {
  it('a block\'s drafts are its palette\'s drafts that hold it, newest first', () => {
    const palettes = [{
      palette: 'acme',
      drafts: [
        draft('pr-42-v3', 'pr-42', 3, ['button']),
        draft('agent-john-v2', 'agent-john', 2, ['card']),
        draft('local-main-v1', 'local-main', 1, ['button', 'card']),
      ],
    }];
    expect(BlockDraftRules.draftsOfBlock(palettes, button).map((d) => d.id)).toEqual(['pr-42-v3', 'local-main-v1']);
    expect(BlockDraftRules.draftsOfBlock(palettes, '_ns_other_t_component_n_button_v_0_0_1')).toEqual([]);
    expect(BlockDraftRules.draftsOfBlock(palettes, '_ns_acme_t_prefab_n_button_v_live'), 'a prefab has no drafts').toEqual([]);
  });

  it('reads a block\'s own rule before its palette\'s whole draft', () => {
    expect(BlockDraftRules.draftOfBlock(undefined, button)).toBeNull();
    expect(BlockDraftRules.draftOfBlock('acme.button:pr-42-v3', button)).toBe('pr-42-v3');
    expect(BlockDraftRules.draftOfBlock('acme.button:pr-42-v3', card)).toBeNull();
    expect(BlockDraftRules.draftOfBlock('acme:agent-john-v2,acme.button:pr-42-v3', card)).toBe('agent-john-v2');
    expect(BlockDraftRules.draftOfBlock('acme:agent-john-v2,acme.button:pr-42-v3', button)).toBe('pr-42-v3');
  });

  it('writes one rule a block, in the one spelling; the released version is no rule', () => {
    expect(BlockDraftRules.withBlockDraft(undefined, button, 'pr-42-v3')).toBe('acme.button:pr-42-v3');
    expect(BlockDraftRules.withBlockDraft('acme.button:pr-42-v3', card, 'mr-7-v1')).toBe('acme.button:pr-42-v3,acme.card:mr-7-v1');
    expect(BlockDraftRules.withBlockDraft('acme.button:pr-42-v3,acme.card:mr-7-v1', button, 'pr-42-v5')).toBe('acme.button:pr-42-v5,acme.card:mr-7-v1');
    expect(BlockDraftRules.withBlockDraft('acme.button:pr-42-v3', button, null)).toBeNull();
    expect(BlockDraftRules.withBlockDraft('acme.button:pr-42-v3,acme.card:mr-7-v1', card, null)).toBe('acme.button:pr-42-v3');
    expect(BlockDraftRules.withBlockDraft('acme.button:pr-42-v3', '_ns_acme_t_prefab_n_hero_v_live', 'mr-7-v2'), 'not a block: unchanged').toBe('acme.button:pr-42-v3');
  });
});
