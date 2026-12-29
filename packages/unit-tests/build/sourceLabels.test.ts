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

  it('normalizes foreign drives and mixed slash/case Windows formats identically without path.win32', () => {
    const posixSources = [
      'src/local.ts',
      'src\\nested\\..\\localWin.ts',
      'C:/private/lib/a.ts',
      'C:\\private\\lib\\b.ts',
      'D:\\private\\deps\\node_modules\\pkg\\index.js',
      'C:/workspace/packages/core/util.ts',
    ];
    const posixNormalized = normalizeSourcemap(JSON.stringify({ sources: posixSources }), '/project');
    expect(JSON.parse(posixNormalized).sources).toEqual([
      'src/local.ts',
      'src/localWin.ts',
      'external/2/a.ts',
      'external/3/b.ts',
      'node_modules/pkg/index.js',
      'packages/core/util.ts',
    ]);
    expect(normalizeSourcemap(posixNormalized, '/project')).toBe(posixNormalized);

    const winSources = [
      'C:/work/app/pages/home.ts',
      '/work/app/pages/other.ts',
      'C:/WORK/App/pages/last.ts',
      'c:\\work\\app\\tiles\\btn\\btn.tsx',
      'src\\nested\\..\\helper.ts',
      'D:/private/secret/leak.ts',
      'D:\\private\\ui\\node_modules\\lib\\app.js',
      'C:/work/other/secret.ts',
      '/posix/other/file.ts',
      'custom:module',
    ];
    const winNormalized = normalizeSourcemap(JSON.stringify({ sources: winSources }), 'C:\\work\\app');
    expect(JSON.parse(winNormalized).sources).toEqual([
      'pages/home.ts',
      'pages/other.ts',
      'pages/last.ts',
      'tiles/btn/btn.tsx',
      'src/helper.ts',
      'external/5/leak.ts',
      'node_modules/lib/app.js',
      'external/7/secret.ts',
      'external/8/file.ts',
      'custom:module',
    ]);
    expect(normalizeSourcemap(winNormalized, 'C:\\work\\app')).toBe(winNormalized);
  });

  it('normalizes file:/// and file:// URLs across POSIX, Windows drives, and UNC hosts', () => {
    const posixUrlSources = [
      'file:///project/src/inProject.ts',
      'file:///home/alice/lib/help.ts',
      'file:///C:/private/lib/win.ts',
      'file:///C%3A/private/lib/encoded.ts',
      'file:///D:/deps/node_modules/pkg/entry.js',
      'file://localhost/project/src/localHost.ts',
      'file://corp/secret/team/uncUrl.ts',
    ];
    const posixNormalized = normalizeSourcemap(JSON.stringify({ sources: posixUrlSources }), '/project');
    expect(JSON.parse(posixNormalized).sources).toEqual([
      'src/inProject.ts',
      'external/1/help.ts',
      'external/2/win.ts',
      'external/3/encoded.ts',
      'node_modules/pkg/entry.js',
      'src/localHost.ts',
      'external/6/uncUrl.ts',
    ]);
    expect(normalizeSourcemap(posixNormalized, '/project')).toBe(posixNormalized);

    const winUrlSources = [
      'file:///C:/work/app/pages/home.ts',
      'file:///c:/work/app/src/lower.ts',
      'file:///D:/private/lib/other.ts',
    ];
    const winNormalized = normalizeSourcemap(JSON.stringify({ sources: winUrlSources }), 'C:/work/app');
    expect(JSON.parse(winNormalized).sources).toEqual([
      'pages/home.ts',
      'src/lower.ts',
      'external/2/other.ts',
    ]);
    expect(normalizeSourcemap(winNormalized, 'C:/work/app')).toBe(winNormalized);
  });

  it('normalizes local and foreign UNC paths without leaking host or share names', () => {
    const uncBase = '\\\\server\\share\\project';
    const uncSources = [
      '\\\\server\\share\\project\\src\\app.ts',
      '//SERVER/Share/project/tiles/card.tsx',
      'file://server/share/project/lib/util.ts',
      '\\\\server\\share\\sibling\\secret.ts',
      '\\\\other\\share\\project\\src\\foreign.ts',
      '\\\\server\\other\\project\\src\\alt.ts',
      '\\\\corp\\deps\\node_modules\\pkg\\index.js',
      '//corp/repo/packages/core/mod.ts',
    ];
    const uncNormalized = normalizeSourcemap(JSON.stringify({ sources: uncSources }), uncBase);
    expect(JSON.parse(uncNormalized).sources).toEqual([
      'src/app.ts',
      'tiles/card.tsx',
      'lib/util.ts',
      'external/3/secret.ts',
      'external/4/foreign.ts',
      'external/5/alt.ts',
      'node_modules/pkg/index.js',
      'packages/core/mod.ts',
    ]);
    expect(uncNormalized).not.toMatch(/server|share|other|corp|sibling|\\/i);
    expect(normalizeSourcemap(uncNormalized, uncBase)).toBe(uncNormalized);

    const posixWithUnc = [
      '\\\\corp\\secret\\dir\\leak.ts',
      '//corp/secret/dir/leak2.ts',
      '\\\\?\\C:\\private\\ext\\a.ts',
      '\\\\?\\UNC\\corp\\secret\\b.ts',
    ];
    const posixNormalized = normalizeSourcemap(JSON.stringify({ sources: posixWithUnc }), '/project');
    expect(JSON.parse(posixNormalized).sources).toEqual([
      'external/0/leak.ts',
      'external/1/leak2.ts',
      'external/2/a.ts',
      'external/3/b.ts',
    ]);
    expect(posixNormalized).not.toMatch(/corp|secret|private|C:|\\/i);
    expect(normalizeSourcemap(posixNormalized, '/project')).toBe(posixNormalized);
  });
});
