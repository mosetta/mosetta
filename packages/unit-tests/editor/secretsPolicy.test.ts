import { describe, expect, it } from 'vitest';
import { SecretsPolicy } from '../../editor/tiles/content/secretsClient';
import type { IProjectSecret } from '../../editor/tiles/content/secretsClient';

const SAMPLE_SECRETS: readonly IProjectSecret[] = [
  { scope: '/', name: 'GLOBAL_FLAG', secret: false, value: 'on', updatedAt: '2026-12-09T00:00:00Z', updatedBy: 'alice' },
  { scope: '/shop/booking', name: 'BOOKING_KEY', secret: true, updatedAt: '2026-12-09T00:00:00Z', updatedBy: 'bob' },
  { scope: '/shop', name: 'ALPHA_KEY', secret: true, updatedAt: '2026-12-09T00:00:00Z', updatedBy: null },
  { scope: '/@mosetta/blog-kit/articleList', name: 'FEED_URL', secret: false, value: 'https://blog.example/rss', updatedAt: '2026-12-09T00:00:00Z', updatedBy: 'alice' },
];

describe('SecretsPolicy (PM-0041 grouping, filtering, and scoped tile discovery)', () => {
  it('parses scoped package namespaces and tile names accurately', () => {
    expect(SecretsPolicy.parseScope('/', 'shop')).toEqual({ namespace: '/', moduleName: '' });
    expect(SecretsPolicy.parseScope('/shop', 'shop')).toEqual({ namespace: 'shop', moduleName: '' });
    expect(SecretsPolicy.parseScope('/shop/booking', 'shop')).toEqual({ namespace: 'shop', moduleName: 'booking' });
    expect(SecretsPolicy.parseScope('/@mosetta/blog-kit', 'shop')).toEqual({ namespace: '@mosetta/blog-kit', moduleName: '' });
    expect(SecretsPolicy.parseScope('/@mosetta/blog-kit/articleList', 'shop')).toEqual({
      namespace: '@mosetta/blog-kit',
      moduleName: 'articleList',
    });
    expect(SecretsPolicy.scopeGroupKey('/@mosetta/blog-kit/articleList')).toBe('/@mosetta/blog-kit');
    expect(SecretsPolicy.scopeTileLabel('/@mosetta/blog-kit/articleList')).toBe('articleList');
    expect(SecretsPolicy.scopeTileLabel('/shop')).toBe('All tiles');
  });

  it('collects sorted unique non-internal tiles grouped by namespace', () => {
    const tiles = SecretsPolicy.collectTilesByNamespace([
      { reference: { namespace: 'shop', name: 'checkout' }, internal: false },
      { reference: { namespace: 'shop', name: 'booking' }, internal: false },
      { reference: { namespace: 'shop', name: 'booking' }, internal: false },
      { reference: { namespace: 'shop', name: 'internalWorker' }, internal: true },
      { reference: { namespace: '@mosetta/blog-kit', name: 'articleList' }, internal: false },
    ]);
    expect(tiles).toEqual({
      shop: ['booking', 'checkout'],
      '@mosetta/blog-kit': ['articleList'],
    });
  });

  it('groups secrets by scope with own site first, palettes alphabetically, and global last', () => {
    const groups = SecretsPolicy.groupByScope(SAMPLE_SECRETS, 'shop');
    expect(groups.map((g) => g.key)).toEqual(['/shop', '/@mosetta/blog-kit', '/']);
    expect(groups[0].items.map((i) => i.name)).toEqual(['ALPHA_KEY', 'BOOKING_KEY']);
    expect(groups[1].items.map((i) => i.name)).toEqual(['FEED_URL']);
    expect(groups[2].items.map((i) => i.name)).toEqual(['GLOBAL_FLAG']);
  });

  it('filters secrets into a sorted flat list matching name, scope, tile, or plain value', () => {
    expect(SecretsPolicy.filterSecrets(SAMPLE_SECRETS, 'booking', 'shop').map((s) => s.name)).toEqual(['BOOKING_KEY']);
    expect(SecretsPolicy.filterSecrets(SAMPLE_SECRETS, 'rss', 'shop').map((s) => s.name)).toEqual(['FEED_URL']);
    expect(SecretsPolicy.filterSecrets(SAMPLE_SECRETS, 'blog-kit', 'shop').map((s) => s.name)).toEqual(['FEED_URL']);
    expect(SecretsPolicy.filterSecrets(SAMPLE_SECRETS, 'nothing-here', 'shop')).toEqual([]);
  });
});
