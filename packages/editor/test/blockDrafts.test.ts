// A page draft's blocks from drafts: the rules the block version menu reads and writes.
import { describe, expect, it } from 'vitest';
import type { IPageDoc } from '@mosetta/content';
import { BlockDraftRules } from '../tiles/canvas/blockDrafts';
import { knownPalettesOf } from '../tiles/canvas/canvasStagePopovers';
import { catalogVersions } from '../tiles/content/catalogVersions';

const button = 'acme@0.0.4/button';
const card = 'acme@0.0.4/card';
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
    expect(BlockDraftRules.draftsOfBlock(palettes, 'other@0.0.1/button')).toEqual([]);
    expect(BlockDraftRules.draftsOfBlock(palettes, 'acme@live/button/prefab'), 'a prefab has no drafts').toEqual([]);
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
    expect(BlockDraftRules.withBlockDraft('acme.button:pr-42-v3', 'acme@live/hero/prefab', 'mr-7-v2'), 'not a block: unchanged').toBe('acme.button:pr-42-v3');
  });

  it('handles dotted and multi-segment palette names without mis-splitting whole-palette overrides', () => {
    expect(BlockDraftRules.draftOfBlock('my.pkg:d-1', 'my.pkg@1.0.0/card')).toBe('d-1');
    expect(BlockDraftRules.draftOfBlock('my.pkg:d-1,my.pkg.sub:d-6,my.pkg.sub.card:d-2', 'my.pkg.sub@1.0.0/card', ['my.pkg', 'my.pkg.sub'])).toBe('d-2');
    expect(BlockDraftRules.draftOfBlock('my.pkg:d-1,my.pkg.sub:d-6', 'my.pkg.sub@1.0.0/card', ['my.pkg', 'my.pkg.sub'])).toBe('d-6');
    expect(BlockDraftRules.withBlockDraft('my.pkg:d-1', 'my.pkg@1.0.0/card', 'd-2')).toBe('my.pkg:d-1,my.pkg.card:d-2');
    expect(BlockDraftRules.withBlockDraft('my.pkg:d-1', 'my@1.0.0/pkg', null, ['my', 'my.pkg'])).toBe('my.pkg:d-1');
    expect(BlockDraftRules.withBlockDraft('my.pkg:d-1', 'my@1.0.0/pkg', null, ['my'])).toBeNull();
  });

  it('knownPalettesOf aggregates paletteDrafts, catalog versions, and document references', () => {
    const versions = catalogVersions(
      [{ id: 'my.pkg@1.0.0/card', reference: { namespace: 'my.pkg', name: 'card', version: '1.0.0', type: 'component' }, hasEditor: false }],
      [{ id: 'my.pkg.sub@1.0.0/__palette__/distribution', namespace: 'my.pkg.sub', version: '1.0.0', title: 'Sub' }],
    );
    const doc: IPageDoc = {
      id: 'home',
      pattern: '/',
      reference: '@acme/shell@1.0.0/page',
      children: [{ id: 'c1', reference: 'other.pkg@2.0.0/hero', children: [] }],
    };
    const known = knownPalettesOf(
      [{ palette: 'drafts.only', drafts: [draft('d-1', 'pr-1', 1, ['card'])] }],
      versions,
      doc,
    );
    expect([...known].sort()).toEqual(['@acme/shell', 'drafts.only', 'my.pkg', 'my.pkg.sub', 'other.pkg']);
  });
});
