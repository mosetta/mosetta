import { describe, expect, it } from 'vitest';
import { collectSsrRefs } from '../src/router/closure';
import { collectBrowserBoot, mosaicTileSlice } from '../src/scriptEntries';
import type { TTileDescriptors } from '../src/scriptEntries';
import {
  DISABLED_EXTENSIONS_HEADER,
  disabledExtensionsOf,
  encodeDisabledExtensions,
  resolveSlotExtensions,
} from '../src/ssr/extensions';
import { selectExtensionPointCandidates } from '../src/factory/extensionPointGate';

describe('server extension slot resolution and boot closure', () => {
  const catalog: TTileDescriptors = {
    '@acme/host@1.0.0/root/component': { id: '@acme/host@1.0.0/root/component', dependencies: [] },
    '@acme/host@1.0.0/root/script': { id: '@acme/host@1.0.0/root/script', dependencies: [] },
    '@acme/host@1.0.0/home/component': {
      id: '@acme/host@1.0.0/home/component',
      definesSlots: ['workbench.home.banners'],
      dependencies: [],
    },
    '@acme/guest-a@1.0.0/banner/component': {
      id: '@acme/guest-a@1.0.0/banner/component',
      extendsSlot: { target: 'workbench.home.banners', order: 20 },
      assets: ['banner.styles.css'],
      integrity: 'sha384-guestA1',
      dependencies: [],
    },
    '@acme/guest-a@1.1.0/banner/component': {
      id: '@acme/guest-a@1.1.0/banner/component',
      extendsSlot: { target: 'workbench.home.banners', order: 5 },
      assets: ['banner.styles.css'],
      integrity: 'sha384-guestA11',
      dependencies: [],
    },
    '@acme/guest-b@1.0.0/alert/component': {
      id: '@acme/guest-b@1.0.0/alert/component',
      extendsSlot: { target: 'workbench.home.banners', order: 1 },
      assets: ['alert.styles.css'],
      integrity: 'sha384-guestB',
      provider: 'secondary',
      dependencies: [],
    },
  };

  const page = {
    id: 'root',
    ssr: true,
    pattern: '/workbench',
    reference: '@acme/host@1.0.0/root/component',
    children: [{ id: 'home', reference: '@acme/host@1.0.0/home/component', children: [] }],
  };

  it('resolves latest version per guest tile, orders by order/palette, and respects disabledExtensions without mutating page JSON', () => {
    const before = JSON.stringify(page);
    const resolved = resolveSlotExtensions({ doc: page, catalog });
    expect(JSON.stringify(page)).toBe(before);
    expect(resolved['workbench.home.banners']).toEqual([
      { reference: '@acme/guest-b@1.0.0/alert/component', palette: '@acme/guest-b', order: 1 },
      { reference: '@acme/guest-a@1.1.0/banner/component', palette: '@acme/guest-a', order: 5 },
    ]);

    const filtered = resolveSlotExtensions({
      doc: page,
      catalog,
      disabledExtensions: [{ palette: '@acme/guest-b', kind: 'slot', name: 'workbench.home.banners' }],
    });
    expect(filtered['workbench.home.banners']).toEqual([
      { reference: '@acme/guest-a@1.1.0/banner/component', palette: '@acme/guest-a', order: 5 },
    ]);
  });

  it('includes resolved guest tiles in SSR refs, JS preloads, CSS stylesheets, and envelope catalog slice', () => {
    const extensions = resolveSlotExtensions({ doc: page, catalog });
    const enriched = { ...page, extensions };

    const ssrRefs = collectSsrRefs(enriched);
    expect(ssrRefs).toContain('@acme/guest-a@1.1.0/banner/component');
    expect(ssrRefs).toContain('@acme/guest-b@1.0.0/alert/component');

    const boot = collectBrowserBoot(enriched, catalog, { secondary: 'https://cdn-b.example/' });
    expect(boot.preloadPaths.some((link) => link.path.includes('@acme/guest-a@1.1.0/banner/'))).toBe(true);
    expect(boot.stylePaths.some((link) => link.path.includes('banner.styles.css'))).toBe(true);
    expect(boot.stylePaths.some((link) => link.path.startsWith('https://cdn-b.example/') && link.path.includes('alert.styles.css'))).toBe(true);

    const slice = mosaicTileSlice(enriched, catalog);
    expect(slice['@acme/guest-a@1.1.0/banner/component']).toBeDefined();
    expect(slice['@acme/guest-b@1.0.0/alert/component']?.provider).toBe('secondary');
  });

  it('round-trips DISABLED_EXTENSIONS_HEADER canonically and filters data point candidates', () => {
    const encoded = encodeDisabledExtensions([
      { palette: '@acme/b', kind: 'point', name: 'mosetta.entity-badges' },
      { palette: '@acme/a', kind: 'slot', name: 'workbench.home.banners', source: 'host' },
    ]);
    const headers = new Headers({ [DISABLED_EXTENSIONS_HEADER]: encoded });
    const parsed = disabledExtensionsOf(headers);
    expect(parsed).toHaveLength(2);

    const offers = new Map([
      ['@acme/a@1.0.0/badges/server', { actions: [{ name: 'a', description: '', input: {}, provides: ['mosetta.entity-badges'] }], handlers: [] }],
      ['@acme/b@1.0.0/badges/server', { actions: [{ name: 'b', description: '', input: {}, provides: ['mosetta.entity-badges'] }], handlers: [] }],
    ]);
    const active = selectExtensionPointCandidates({
      point: 'mosetta.entity-badges',
      offers,
      disabledExtensions: parsed,
    });
    expect(active.map((c) => c.palette)).toEqual(['@acme/a']);
  });
});
