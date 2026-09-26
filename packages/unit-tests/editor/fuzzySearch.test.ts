// The block search forgives the wrong keyboard layout and small typos, and still ranks exact
// matches first.
import { describe, expect, it } from 'vitest';
import { editDistance, matchFuzzy, otherLayout, rankFuzzy } from '../../editor/modules/content/fuzzySearch';

const names = ['heading', 'text', 'image', 'productCard', 'reviewStars', 'button', 'list', 'item', 'qwerty'];
const found = (term: string) => rankFuzzy(names, term, (n) => n).map(({ item }) => item);

describe('keyboard layout', () => {
  it('reads Cyrillic as the Latin keys it was typed on, and back', () => {
    expect(otherLayout('йцук')).toBe('qwer');
    expect(otherLayout('руфвштп')).toBe('heading');
    expect(otherLayout('qwer')).toBe('йцук');
  });

  it('finds a block typed with the Russian layout on', () => {
    expect(found('йцук')[0]).toBe('qwerty');
    expect(found('руфвштп')[0]).toBe('heading');
    expect(found('КУМШУ')[0], 'case does not matter').toBe('reviewStars');
  });

  it('highlights where the other-layout spelling matched', () => {
    expect(matchFuzzy('heading', 'руф')?.indices).toEqual([0, 1, 2]);
  });
});

describe('typos', () => {
  it('counts a swap of neighbours as one edit', () => {
    expect(editDistance('haeding', 'heading')).toBe(1);
    expect(editDistance('headng', 'heading')).toBe(1);
    expect(editDistance('heaading', 'heading')).toBe(1);
    expect(editDistance('hwading', 'heading')).toBe(1);
  });

  it('finds a name through a swap, a missing, an extra or a wrong letter', () => {
    for (const term of ['haeding', 'headng', 'heaading', 'hwading']) {
      expect(found(term)[0], term).toBe('heading');
    }
  });

  it('forgives a typo at the start of an inner word', () => {
    expect(found('crad')).toContain('productCard');
  });

  it('forgives a typo typed in the wrong layout', () => {
    // "haeding" with the Russian layout on
    expect(found(otherLayout('haeding'))[0]).toBe('heading');
  });

  it('never forgives a term shorter than three letters — it would match everything', () => {
    expect(matchFuzzy('heading', 'hx')).toBeNull();
  });

  it('allows one edit up to four letters and two from five', () => {
    expect(matchFuzzy('button', 'bxxt')).toBeNull(); // two edits on four letters
    expect(matchFuzzy('button', 'bxttxn')).not.toBeNull(); // two edits on six letters
  });
});

describe('ranking', () => {
  it('an exact prefix beats a typo match', () => {
    // "item" is a prefix of item and one edit from "text"'s neighbours — the prefix comes first
    expect(found('item')[0]).toBe('item');
  });

  it('an empty term keeps everything', () => {
    expect(found('')).toHaveLength(names.length);
  });
});
