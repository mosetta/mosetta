import { describe, expect, it } from 'vitest';
import { ArticleEntries, entryIn } from '../tiles/articleList/articleListCommon';
import type { IArticleListEntry } from '../tiles/articleList/articleListCommon';
import { settings as articleListSchema } from '../tiles/articleList/articleList.settings';
import { settings as categoriesSchema } from '../tiles/categories/categories.settings';
import { CategoryFilter } from '../tiles/category/categoryCommon';
import { settings as categorySchema } from '../tiles/category/category.settings';
import { ScriptTag, parseAttributes } from '../tiles/script/scriptCommon';
import { settings as scriptSchema } from '../tiles/script/script.settings';
import { settings as sliderSchema } from '../tiles/slider/slider.settings';

const SAMPLE_ENTRIES: readonly IArticleListEntry[] = [
  {
    pattern: '/blog/post-1',
    name: 'post-1',
    title: 'Hello World',
    description: 'First article',
    image: 'https://cdn.example.com/a.jpg',
    date: '2026-05-01',
    category: 'news',
    i18n: {
      de: { title: 'Hallo Welt', description: 'Erster Artikel' },
      fr: { title: '   ', description: 'Premier article' },
    },
  },
  {
    pattern: '/blog/post-2',
    name: 'post-2',
    title: 'Deep Dive',
    description: 'Second article',
    image: '/images/b.jpg',
    date: '2026-05-02',
    category: 'guides',
  },
  {
    pattern: '/blog/post-3',
    name: 'post-3',
    title: 'Release Notes',
    description: 'Third article',
    image: '',
    date: '2026-05-03',
    category: 'news',
  },
];

describe('ArticleEntries', () => {
  it('localizes title and description, ignores blank translations, and strips i18n map', () => {
    const de = ArticleEntries.localize(SAMPLE_ENTRIES[0], 'de');
    expect(de.title).toBe('Hallo Welt');
    expect(de.description).toBe('Erster Artikel');
    expect('i18n' in de).toBe(false);

    const fr = entryIn(SAMPLE_ENTRIES[0], 'fr');
    expect(fr.title).toBe('Hello World');
    expect(fr.description).toBe('Premier article');
  });

  it('filters by category and applies limit (0 means all)', () => {
    const newsAll = ArticleEntries.select({ entries: SAMPLE_ENTRIES, lang: 'en', category: 'news', limit: 0 });
    expect(newsAll.map((entry) => entry.name)).toEqual(['post-1', 'post-3']);

    const newsLimited = ArticleEntries.select({ entries: SAMPLE_ENTRIES, lang: 'de', category: 'news', limit: 1 });
    expect(newsLimited.map((entry) => entry.title)).toEqual(['Hallo Welt']);

    const all = ArticleEntries.select({ entries: SAMPLE_ENTRIES, lang: 'en', category: '', limit: 2 });
    expect(all.map((entry) => entry.name)).toEqual(['post-1', 'post-2']);
  });

  it('formats ISO dates in the reader locale and falls back on invalid dates or locales', () => {
    expect(ArticleEntries.formatDate('2026-05-01', 'en-US')).toBe('May 1, 2026');
    expect(ArticleEntries.formatDate('not-a-date', 'en-US')).toBe('not-a-date');
    expect(ArticleEntries.formatDate('2026-05-01', 'invalid_locale!!!')).toBe('2026-05-01');
  });

  it('allows only https:// and site-relative backdrop URLs without quotes or spaces', () => {
    expect(ArticleEntries.backdropCssUrl('https://cdn.example.com/a.jpg')).toBe('url("https://cdn.example.com/a.jpg")');
    expect(ArticleEntries.backdropCssUrl('/media/cover.webp')).toBe('url("/media/cover.webp")');
    expect(ArticleEntries.backdropCssUrl('http://insecure.example.com/a.jpg')).toBeUndefined();
    expect(ArticleEntries.backdropCssUrl('javascript:alert(1)')).toBeUndefined();
    expect(ArticleEntries.backdropCssUrl('https://example.com/a"b.jpg')).toBeUndefined();
    expect(ArticleEntries.backdropCssUrl('')).toBeUndefined();
  });
});

describe('ScriptTag', () => {
  it('validates https:// script sources and builds deferred head attributes', () => {
    expect(ScriptTag.isValidSrc('https://plausible.io/js/script.js')).toBe(true);
    expect(ScriptTag.isValidSrc('  https://umami.is/script.js  ')).toBe(true);
    expect(ScriptTag.isValidSrc('http://example.com/a.js')).toBe(false);
    expect(ScriptTag.isValidSrc('')).toBe(false);

    expect(ScriptTag.buildHeadAttributes('https://plausible.io/js/script.js', 'data-domain=example.com')).toEqual({
      src: 'https://plausible.io/js/script.js',
      defer: '',
      'data-domain': 'example.com',
    });
    expect(ScriptTag.buildHeadAttributes('http://evil.example/a.js', 'data-x=1')).toBeNull();
  });

  it('parses safe name=value lines and drops src, on* handlers, and malformed lines', () => {
    const raw = [
      'data-domain=example.com',
      'data-api=https://stats.example.com/event?a=1',
      'src=https://override.example/bad.js',
      'onload=alert(1)',
      'ONERROR=alert(2)',
      '123bad=nope',
      'missing-equals',
      '=no-name',
    ].join('\r\n');

    expect(ScriptTag.parseAttributes(raw)).toEqual({
      'data-domain': 'example.com',
      'data-api': 'https://stats.example.com/event?a=1',
    });
    expect(parseAttributes('data-id=42')).toEqual({ 'data-id': '42' });
  });
});

describe('CategoryFilter', () => {
  it('normalizes keys, matches current route category, and builds query patches', () => {
    expect(CategoryFilter.normalizeKey('Grammar')).toBe('grammar');
    expect(CategoryFilter.isCurrent(undefined, '')).toBe(true);
    expect(CategoryFilter.isCurrent('news', 'news')).toBe(true);
    expect(CategoryFilter.isCurrent('news', 'guides')).toBe(false);
    expect(CategoryFilter.queryPatch('news')).toEqual({ category: 'news' });
    expect(CategoryFilter.queryPatch('')).toEqual({ category: null });
  });
});

describe('@mosetta/blog-kit settings schemas', () => {
  it('accepts valid tile settings and rejects malformed values', () => {
    expect(articleListSchema.safeParse({
      prefix: '/blog/',
      limit: 10,
      readMore: 'Read more',
      showDate: true,
      coverBackdrop: true,
      filterByCategory: true,
    }).success).toBe(true);
    expect(articleListSchema.safeParse({
      prefix: 'blog/',
      limit: -1,
      readMore: '',
      showDate: true,
      coverBackdrop: true,
      filterByCategory: true,
    }).success).toBe(false);

    expect(categoriesSchema.safeParse({}).success).toBe(true);
    expect(categorySchema.safeParse({ label: 'All', key: '' }).success).toBe(true);

    expect(scriptSchema.safeParse({ src: 'https://plausible.io/js/script.js', attributes: '' }).success).toBe(true);
    expect(scriptSchema.safeParse({ src: 'http://plausible.io/js/script.js', attributes: '' }).success).toBe(false);

    expect(sliderSchema.safeParse({ height: 320 }).success).toBe(true);
    expect(sliderSchema.safeParse({ height: 0 }).success).toBe(false);
  });
});
