import { describe, expect, it } from 'vitest';
import { ForgeFsError, MutableMemoryFileSystem, normalizeVirtualPath } from '../src/browser-forge';

describe('@mosetta/browser-forge: MutableMemoryFileSystem', () => {
  it('normalizes virtual paths without trailing slashes except root', () => {
    expect(normalizeVirtualPath('/')).toBe('/');
    expect(normalizeVirtualPath('/palette/tiles/')).toBe('/palette/tiles');
    expect(normalizeVirtualPath('/palette/./tiles/../tiles/a.ts')).toBe('/palette/tiles/a.ts');
  });

  it('tracks monotonic versions, text cache invalidation, and directory trees', () => {
    const mfs = new MutableMemoryFileSystem();
    expect(mfs.mtimeMs('/palette/a.ts')).toBeNull();
    expect(mfs.versionOf('/palette/a.ts')).toBe('0');

    const v1 = mfs.writeText('/palette/tiles/a/a.tsx', 'export const a = 1;');
    const v2 = mfs.writeText('/palette/tiles/a/a.tsx', 'export const a = 2;');
    expect(v2).toBeGreaterThan(v1);
    expect(mfs.mtimeMs('/palette/tiles/a/a.tsx')).toBe(v2);
    expect(mfs.versionOf('/palette/tiles/a/a.tsx')).toBe(String(v2));

    expect(mfs.readFile('/palette/tiles/a/a.tsx', 'utf8')).toBe('export const a = 2;');
    expect(mfs.readFile('/palette/tiles/a/a.tsx')).toBeInstanceOf(Uint8Array);
    expect(mfs.isDirectory('/palette/tiles/a/')).toBe(true);
    expect(mfs.exists('/palette/tiles/a')).toBe(true);
    expect(mfs.realPath('/palette/tiles/a/a.tsx')).toBe('/palette/tiles/a/a.tsx');

    // Overwriting with raw bytes invalidates the cached decoded string
    const v3 = mfs.set('/palette/tiles/a/a.tsx', new TextEncoder().encode('export const a = 3;'));
    expect(v3).toBeGreaterThan(v2);
    expect(mfs.readText('/palette/tiles/a/a.tsx')).toBe('export const a = 3;');

    mfs.writeText('/palette/package.json', '{"name":"demo","version":"1.0.0"}');
    expect(mfs.readJson('/palette/package.json')).toEqual({ name: 'demo', version: '1.0.0' });

    const dirEntries = mfs.readDir('/palette').sort((x, y) => x.name.localeCompare(y.name));
    expect(dirEntries).toEqual([
      { name: 'package.json', isDirectory: false },
      { name: 'tiles', isDirectory: true },
    ]);
  });

  it('removes files cleanly and diffs syncPrefix while preserving node_modules', () => {
    const mfs = new MutableMemoryFileSystem();
    mfs.writeText('/palette/tiles/a/a.tsx', 'export const a = 1;');
    mfs.writeText('/palette/tiles/old/old.tsx', 'export const old = true;');
    mfs.writeText('/palette/node_modules/pkg/index.js', 'module.exports = 1;');

    const diff = mfs.syncPrefix('/palette', {
      'tiles/a/a.tsx': 'export const a = 2;',
      'tiles/b/b.tsx': 'export const b = 3;',
    });

    expect(diff.added).toEqual(['/palette/tiles/b/b.tsx']);
    expect(diff.updated).toEqual(['/palette/tiles/a/a.tsx']);
    expect(diff.removed).toEqual(['/palette/tiles/old/old.tsx']);
    expect(mfs.exists('/palette/tiles/old/old.tsx')).toBe(false);
    expect(mfs.exists('/palette/node_modules/pkg/index.js')).toBe(true);

    expect(mfs.listFiles('/palette/tiles').sort()).toEqual([
      '/palette/tiles/a/a.tsx',
      '/palette/tiles/b/b.tsx',
    ]);
    expect(mfs.listFiles().length).toBe(3);

    expect(mfs.removeFile('/palette/tiles/b/b.tsx')).toBe(true);
    expect(mfs.removeFile('/palette/tiles/b/b.tsx')).toBe(false);
    expect(mfs.mtimeMs('/palette/tiles/b/b.tsx')).toBeNull();
  });

  it('throws ForgeFsError with ENOENT code for missing files and directories', () => {
    const mfs = new MutableMemoryFileSystem();
    for (const op of [
      () => mfs.readFile('/nope.txt'),
      () => mfs.readFile('/nope.txt', 'utf8'),
      () => mfs.readDir('/nope'),
      () => mfs.realPath('/nope'),
    ]) {
      try {
        op();
        expect.unreachable('expected ForgeFsError');
      } catch (err) {
        expect(err).toBeInstanceOf(ForgeFsError);
        expect((err as ForgeFsError).code).toBe('ENOENT');
      }
    }
  });
});
