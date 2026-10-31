// The workbench's look with draft blocks: one rule per block. What is pinned: a block turned on
// from a draft leaves the rule it had from another; a whole draft takes every rule of its palette;
// a block taken off a whole draft leaves the draft's other blocks on, one by one; other palettes'
// rules stay as they are.
import { describe, expect, it } from 'vitest';
import { withBlock, withDraft } from '../../editor/tiles/content/drafts';
import { parsePreviewOverride, previewOverrideKey } from '../../content/src/preview';

const rules = (key: string) => parsePreviewOverride(key)!.rules;
const draft = (n: number, blocks: string[]) => ({ n, version: '0.0.3', at: '2026-10-31T10:00:00Z', blocks });

describe('the look a workbench changes', () => {
  it('a block on from a draft: its rule from another draft goes, other blocks and palettes stay', () => {
    expect(previewOverrideKey(withBlock(rules('acme.card:2,acme.form:2,shop:1'), 'acme', 'card', draft(3, ['card', 'form']), true)))
      .toBe('acme.card:3,acme.form:2,shop:1');
    expect(previewOverrideKey(withBlock(rules('acme.card:3,shop:1'), 'acme', 'card', draft(3, ['card']), false))).toBe('shop:1');
  });

  it('a whole draft takes every rule of its palette; off, its rule alone goes', () => {
    expect(previewOverrideKey(withDraft(rules('acme.card:2,acme.form:2,shop:1'), 'acme', 3, true))).toBe('acme:3,shop:1');
    expect(previewOverrideKey(withDraft(rules('acme:3,shop:1'), 'acme', 3, false))).toBe('shop:1');
  });

  it('a block taken off a whole draft: the draft\'s other blocks stay on, one by one', () => {
    expect(previewOverrideKey(withBlock(rules('acme:3'), 'acme', 'card', draft(3, ['card', 'form', 'hero']), false))).toBe('acme.form:3,acme.hero:3');
    expect(previewOverrideKey(withBlock(rules('acme:3'), 'acme', 'card', draft(4, ['card']), true)), 'from another draft: the whole goes').toBe('acme.card:4');
  });
});
