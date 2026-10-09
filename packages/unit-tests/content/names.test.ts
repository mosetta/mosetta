// A draft's name: two friendly words drawn from its id — the same id, the same words; a
// publication's name: trimmed and bounded.
import { describe, expect, it } from 'vitest';
import { draftTitleOf, MAX_REVISION_TITLE, revisionTitleOf } from '../../content/src/names';

describe('names', () => {
  it('a draft is named by two words, the same for the same id', () => {
    const title = draftTitleOf('909692b1-3e36-41b3-9ae2-708894bc79f3');
    expect(title).toMatch(/^[a-z]+-[a-z]+$/);
    expect(draftTitleOf('909692b1-3e36-41b3-9ae2-708894bc79f3')).toBe(title);
    const many = new Set(Array.from({ length: 200 }, (_, i) => draftTitleOf(`draft-${i}`)));
    expect(many.size, 'two hundred ids spread over the words').toBeGreaterThan(150);
  });

  it('a publication\'s name is trimmed and bounded; empty is none', () => {
    expect(revisionTitleOf('  Autumn launch ')).toBe('Autumn launch');
    expect(revisionTitleOf('   ')).toBeNull();
    expect(revisionTitleOf(undefined)).toBeNull();
    expect(revisionTitleOf('x'.repeat(200))).toHaveLength(MAX_REVISION_TITLE);
  });
});
