import { describe, expect, it } from 'vitest';
import { resolveClosure } from '../src/router/closure';
import { collectBrowserBoot, fullGraphOf, graphOf, mosaicTileSlice } from '../src/scriptEntries';
import type { ITileDescriptor } from '../src/scriptEntries';

const root = 'kit@1.0.0/page/component';
const script = 'kit@1.0.0/page/script';
const child = 'tiles@1.0.0/button/component';
const lazy = 'tiles@1.0.0/modal/component';
const alias = 'deps/lib@1.0.0/sub';
const page = { reference: root };

describe('page dependency traversal', () => {
  it('keeps stable breadth-first order through aliases, repeated roots, cycles and missing ids', () => {
    const catalog = {
      [root]: { id: root, dependencies: [child, 'missing', child], lazyDependencies: [lazy] },
      [script]: { id: script, dependencies: [root] },
      [child]: { id: child, dependencies: [root, alias + '.js'], provider: 'second', assets: ['button.css'] },
      [alias]: { id: alias },
      [lazy]: { id: lazy, dependencies: [root] },
    };
    expect(resolveClosure([root, script, root], fullGraphOf(catalog))).toEqual([root, script, child, 'missing', lazy, alias]);
    expect(resolveClosure([root, script], graphOf(catalog))).toEqual([root, script, child, 'missing', alias]);
    expect(Object.keys(mosaicTileSlice(page, catalog))).toEqual([root, script, child, lazy, alias]);
    const boot = collectBrowserBoot(page, catalog, { second: 'https://second.test/' });
    expect(boot.stylePaths[0]?.path).toBe('https://second.test/tiles@1.0.0/button/button.css');
    expect(boot.preloadPaths.map(link => link.path)).toContain('deps/lib@1.0.0/sub.js');
    expect(boot.preloadPaths.some(link => link.path.includes('/modal/'))).toBe(false);
  });

  it('reads only reachable descriptors and observes the latest graph on every visit', () => {
    const catalog: Record<string, ITileDescriptor> = {
      [root]: { id: root, dependencies: [child] },
      [child]: { id: child },
      [lazy]: { id: lazy },
      get unrelated(): ITileDescriptor {
        throw new Error('read unrelated descriptor');
      },
    };
    expect(Object.keys(mosaicTileSlice(page, catalog))).toEqual([root, child]);
    expect(collectBrowserBoot(page, catalog).preloadPaths).toHaveLength(2);
    catalog[root] = { id: root, lazyDependencies: [lazy] };
    expect(Object.keys(mosaicTileSlice(page, catalog))).toEqual([root, lazy]);
    expect(collectBrowserBoot(page, catalog).preloadPaths).toHaveLength(1);
  });
});
