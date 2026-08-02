// The legacy `browser` field in package.json — an in-package substitution map (and
// the string form as an alternative entry). Previously handled by
// `@rollup/plugin-node-resolve({ browser: true })`.
//
// A FAKE host is deliberate: in the current closure the field is inert (react-dom is the only
// carrier, and its entries never reach the client graph), so a real build does not exercise the
// mechanism. Without this test it would be unproven code that "works someday".
import { describe, expect, it } from 'vitest';
import { FileSystem } from '../../build/src/fileSystem.mjs';
import { applyBrowserField, applyBrowserEntry, BROWSER_EMPTY } from '../../build/src/browserField.mjs';

const BROWSER = ['browser', 'import'];
const MONOLITH = ['import'];

// the browser field is read via `readJson` + upward walk (`packageMeta` through `exists`) —
// a memory implementation of the port needs only readFile + exists
class MemoryHost extends FileSystem {
  constructor(files) {
    super();
    this.files = files;
  }

  readFile(file) {
    if (!(file in this.files)) throw new Error(`ENOENT ${file}`);
    return this.files[file];
  }

  exists(file) {
    return file in this.files;
  }
}

function host(pkg, extra = {}) {
  return new MemoryHost({
    '/p/package.json': JSON.stringify(pkg),
    '/p/lib/node.js': 'x', '/p/lib/browser.js': 'x', '/p/index.js': 'x', '/p/dist/browser.js': 'x',
    ...extra,
  });
}

describe('browser field (legacy substitution map)', () => {
  it('map substitutes an in-package path', () => {
    // substitution map: a relative path inside the package
    const h = host({ name: 'p', browser: { './lib/node.js': './lib/browser.js' } });
    expect(applyBrowserField(h, '/p/lib/node.js', BROWSER)).toBe('/p/lib/browser.js');
    expect(applyBrowserField(h, '/p/index.js', BROWSER), 'uncovered path left alone').toBe('/p/index.js');
  });

  it('false in the map yields the empty-module marker', () => {
    const h = host({ name: 'p', browser: { './lib/node.js': false } });
    expect(applyBrowserField(h, '/p/lib/node.js', BROWSER)).toBe(BROWSER_EMPTY);
  });

  it('key normalization: without ./ and without extension', () => {
    // keys are written differently in the wild: without `./`, without extension
    const h1 = host({ name: 'p', browser: { 'lib/node.js': './lib/browser.js' } });
    expect(applyBrowserField(h1, '/p/lib/node.js', BROWSER), 'key without ./').toBe('/p/lib/browser.js');
    const h2 = host({ name: 'p', browser: { './lib/node': './lib/browser.js' } });
    expect(applyBrowserField(h2, '/p/lib/node.js', BROWSER), 'key without extension').toBe('/p/lib/browser.js');
  });

  it('without the browser condition the mechanism is silent (monoliths untouched)', () => {
    const h = host({ name: 'p', browser: { './lib/node.js': './lib/browser.js' } });
    expect(applyBrowserField(h, '/p/lib/node.js', MONOLITH)).toBe('/p/lib/node.js');
    expect(applyBrowserField(h, '/p/lib/node.js', null)).toBe('/p/lib/node.js');
  });

  it('string form substitutes the root entry, leaves subpaths alone', () => {
    // string form: an alternative package ENTRY
    const h = host({ name: 'p', main: './index.js', browser: './dist/browser.js' });
    expect(applyBrowserEntry(h, 'p', '/p/index.js', BROWSER)).toBe('/p/dist/browser.js');
    expect(applyBrowserEntry(h, 'p/lib/node.js', '/p/lib/node.js', BROWSER),
      'subpath is not the root entry').toBe('/p/lib/node.js');
    expect(applyBrowserEntry(h, './rel', '/p/index.js', BROWSER), 'relative — not a package entry').toBe('/p/index.js');
  });

  it('exports is newer than the legacy fields and overrides them', () => {
    const h = host({ name: 'p', main: './index.js', browser: './dist/browser.js', exports: { '.': './index.js' } });
    expect(applyBrowserEntry(h, 'p', '/p/index.js', BROWSER)).toBe('/p/index.js');
  });

  it('a package without the browser field passes through', () => {
    const h = host({ name: 'p', main: './index.js' });
    expect(applyBrowserField(h, '/p/index.js', BROWSER)).toBe('/p/index.js');
    expect(applyBrowserEntry(h, 'p', '/p/index.js', BROWSER)).toBe('/p/index.js');
  });
});
