import { describe, expect, it } from 'vitest';
import { FileSystem, snapshotFileSystem } from '../../build/src/fileSystem.mjs';

class CountingFileSystem extends FileSystem {
  counts = { exists: 0, isDirectory: 0, realPath: 0, readDir: 0, readFile: 0, mtimeMs: 0 };

  files = new Map<string, string>([
    ['/app/package.json', '{"name":"demo","version":"1.0.0"}'],
    ['/app/src/a.ts', 'export const a = 1;'],
  ]);

  exists(file: string) {
    this.counts.exists++;
    return this.files.has(file) || file === '/app/src';
  }

  isDirectory(dir: string) {
    this.counts.isDirectory++;
    return dir === '/app/src';
  }

  realPath(file: string) {
    this.counts.realPath++;
    if (!this.files.has(file)) throw new Error(`ENOENT: ${file}`);
    return file;
  }

  readDir(dir: string) {
    this.counts.readDir++;
    if (dir !== '/app/src') throw new Error(`ENOENT: ${dir}`);
    return [{ name: 'a.ts', isDirectory: false }];
  }

  readFile(file: string, encoding: string | null = null) {
    this.counts.readFile++;
    const content = this.files.get(file);
    if (content === undefined) throw new Error(`ENOENT: ${file}`);
    return encoding ? content : new TextEncoder().encode(content);
  }

  mtimeMs(file: string) {
    this.counts.mtimeMs++;
    return this.files.has(file) ? 12345 : null;
  }
}

describe('SnapshotFileSystem', () => {
  it('memoizes exists, isDirectory, realPath, readDir, readFile, readJson, and mtimeMs within one snapshot', () => {
    const inner = new CountingFileSystem();
    const snap = snapshotFileSystem(inner);

    expect(snap.exists('/app/src/a.ts')).toBe(true);
    expect(snap.exists('/app/src/a.ts')).toBe(true);
    expect(snap.exists('/app/missing.ts')).toBe(false);
    expect(snap.exists('/app/missing.ts')).toBe(false);
    expect(inner.counts.exists).toBe(2);

    expect(snap.isDirectory('/app/src')).toBe(true);
    expect(snap.isDirectory('/app/src')).toBe(true);
    expect(inner.counts.isDirectory).toBe(1);

    expect(snap.realPath('/app/src/a.ts')).toBe('/app/src/a.ts');
    expect(snap.realPath('/app/src/a.ts')).toBe('/app/src/a.ts');
    expect(() => snap.realPath('/app/nope.ts')).toThrow('ENOENT');
    expect(() => snap.realPath('/app/nope.ts')).toThrow('ENOENT');
    expect(inner.counts.realPath).toBe(2);

    expect(snap.readDir('/app/src')).toEqual([{ name: 'a.ts', isDirectory: false }]);
    expect(snap.readDir('/app/src')).toEqual([{ name: 'a.ts', isDirectory: false }]);
    expect(inner.counts.readDir).toBe(1);

    expect(snap.readJson('/app/package.json')).toEqual({ name: 'demo', version: '1.0.0' });
    expect(snap.readJson('/app/package.json')).toEqual({ name: 'demo', version: '1.0.0' });
    expect(snap.readFile('/app/package.json', 'utf8')).toBe('{"name":"demo","version":"1.0.0"}');
    expect(inner.counts.readFile).toBe(1);

    expect(snap.mtimeMs('/app/src/a.ts')).toBe(12345);
    expect(snap.mtimeMs('/app/src/a.ts')).toBe(12345);
    expect(inner.counts.mtimeMs).toBe(1);
  });

  it('sees updated files in a new snapshot (no stale cache across dev rebuilds)', () => {
    const inner = new CountingFileSystem();
    const first = snapshotFileSystem(inner);
    expect(first.readFile('/app/src/a.ts', 'utf8')).toBe('export const a = 1;');

    inner.files.set('/app/src/a.ts', 'export const a = 2;');
    expect(first.readFile('/app/src/a.ts', 'utf8')).toBe('export const a = 1;');

    const second = snapshotFileSystem(first);
    expect(second.readFile('/app/src/a.ts', 'utf8')).toBe('export const a = 2;');
  });
});
