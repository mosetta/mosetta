import { describe, expect, it } from 'vitest';
import {
  editDistance,
  fuzzySearch,
  matchFuzzy,
  matchPath,
  otherLayout,
  rankFuzzy,
  wordStarts,
} from '../src/search';

const NAMES = ['heading', 'text', 'image', 'productCard', 'reviewStars', 'button', 'list', 'item', 'qwerty'];
const found = (term: string) => fuzzySearch(NAMES, term, (n) => n).map(({ item }) => item);

describe('@mosetta/app-kit/search', () => {
  describe('keyboard layout (qwerty <-> йцукен)', () => {
    it('translates Cyrillic to Latin keys and back while preserving digits and spaces', () => {
      expect(otherLayout('йцук')).toBe('qwer');
      expect(otherLayout('руфвштп')).toBe('heading');
      expect(otherLayout('qwer')).toBe('йцук');
      expect(otherLayout('123 !')).toBe('123 !');
    });

    it('finds English names typed with Russian layout and Cyrillic names typed with Latin layout', () => {
      expect(found('йцук')[0]).toBe('qwerty');
      expect(found('руфвштп')[0]).toBe('heading');
      expect(found('КУМШУ')[0]).toBe('reviewStars');

      const ruItems = ['главная', 'контакты', 'каталогТоваров'];
      const ruHits = fuzzySearch(ruItems, 'ukfdyfz', (s) => s).map(({ item }) => item);
      expect(ruHits[0]).toBe('главная');
    });

    it('highlights matched indices from the alternate layout and prefers exact typed layout on ties', () => {
      expect(matchFuzzy('heading', 'руф')?.indices).toEqual([0, 1, 2]);
      const direct = matchFuzzy('qwer', 'qwer');
      const swapped = matchFuzzy('йцук', 'qwer');
      expect(direct && swapped && direct.score < swapped.score).toBe(true);
    });
  });

  describe('typos and editDistance', () => {
    it('counts adjacent swaps, deletions, insertions, and substitutions as one edit', () => {
      expect(editDistance('haeding', 'heading')).toBe(1);
      expect(editDistance('headng', 'heading')).toBe(1);
      expect(editDistance('heaading', 'heading')).toBe(1);
      expect(editDistance('hwading', 'heading')).toBe(1);
    });

    it('matches typos across word starts and combined with wrong keyboard layout', () => {
      for (const term of ['haeding', 'headng', 'heaading', 'hwading']) {
        expect(found(term)[0], term).toBe('heading');
      }
      expect(found('crad')).toContain('productCard');
      expect(found(otherLayout('haeding'))[0]).toBe('heading');
    });

    it('enforces edit thresholds: 0 edits below 3 chars, 1 for 3-4 chars, 2 for 5+ chars', () => {
      expect(matchFuzzy('heading', 'hx')).toBeNull();
      expect(matchFuzzy('button', 'bxxt')).toBeNull();
      expect(matchFuzzy('button', 'bxttxn')).not.toBeNull();
    });
  });

  describe('tiers, wordStarts, and ranking', () => {
    it('computes word boundaries for separators, camelCase, alpha-digit, and Cyrillic', () => {
      expect(wordStarts('/blog/productCard2')).toEqual([1, 6, 13, 17]);
      expect(wordStarts('каталогТоваров')).toEqual([0, 7]);
    });

    it('matches prefix, leading-slash prefix, initials, substring, and scatter in tier order', () => {
      expect(matchPath('/blog/post', 'blog')?.tier).toBe(0);
      expect(matchPath('productCard', 'pc')?.tier).toBe(1);
      expect(matchPath('reviewStars', 'view')?.tier).toBe(2);
      expect(matchPath('productCard', 'prdctd')?.tier).toBe(3);
      expect(matchPath('abc', '   ')?.indices).toEqual([]);
      expect(matchPath('abc', 'zzz')).toBeNull();
    });

    it('ranks exact prefix ahead of typo and preserves all items on empty term', () => {
      expect(found('item')[0]).toBe('item');
      expect(rankFuzzy(NAMES, '', (n) => n)).toHaveLength(NAMES.length);
    });
  });
});
