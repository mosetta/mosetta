import { describe, expect, it } from 'vitest';
import { normalizeSourcemap } from '../../build/src/sourcemap.mjs';

describe('source map labels', () => {
  it('preserves mapping indices and embedded source text across relocated checkouts', () => {
    const map = {
      version: 3,
      sources: ['src/main.ts', '../../home/alice/node_modules/.pnpm/a@1/node_modules/a/index.js',
        '../../home/alice/node_modules/.pnpm/a@2/node_modules/a/index.js', '../../home/alice/packages/core/entry.ts',
        '../shared/extra.ts', 'file:///home/alice/lib/help.ts', '<stdin>', 'plugin:virtual.ts'],
      names: ['first'], mappings: 'AAAA,CCCE,CCCF', sourcesContent: ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'],
    };
    const result = normalizeSourcemap(JSON.stringify(map), '/build/checkout');
    expect(JSON.parse(result)).toEqual({ ...map, sources: [
      'src/main.ts', 'node_modules/a/index.js', 'copies/2/node_modules/a/index.js', 'packages/core/entry.ts',
      'external/4/extra.ts', 'external/5/help.ts', '<stdin>', 'plugin:virtual.ts',
    ] });
    expect(normalizeSourcemap(result, '/build/checkout')).toBe(result);
  });

  it('distinguishes Windows drive letters from plugin namespaces', () => {
    const sources = ['C:/work/app/pages/home.ts', 'D:/private/ui/node_modules/lib/app.js', 'custom:module'];
    const normalized = normalizeSourcemap(JSON.stringify({ sources }), 'C:/work/app');
    expect(JSON.parse(normalized).sources).toEqual(['pages/home.ts', 'node_modules/lib/app.js', 'custom:module']);
  });
});
