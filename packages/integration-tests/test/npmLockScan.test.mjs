// package-lock v2/v3 adapter: npm is the scanner's second dialect, because its lock
// carries the layout right in the `packages` keys. A synthetic project checks exactly the
// npm-specifics: hoisting (walk-up to the root), shadowing by a nested node_modules, the
// `link: true` workspace alias, the devDependencies policy, and narrowing the closure down to
// what is imported.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../cli/src/host/nodeFileSystem.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';

const fileSystem = new NodeFileSystem();

describe('npm lock scan (package-lock v3 dialect)', () => {
  let root = '';
  let frameworkDir = '';
  let dev = null;
  const warnings = [];

  function write(rel, body) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }

  function pkgJson(name, version) {
    return JSON.stringify({ name, version, main: './index.js' });
  }

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-npmlock-')));
    frameworkDir = path.join(root, 'no-framework-here'); // the framework layer plays no part in this test

    // sources: react, foo, the wslib workspace and devlib (the offender for the devDependencies
    // policy) are imported; bar is declared but NOT imported
    write('package.json', JSON.stringify({
      name: 'npm-fixture',
      version: '1.0.0',
      dependencies: { react: '^18', foo: '^1', wslib: '^1', bar: '^1' },
      devDependencies: { devlib: '^1' },
    }));
    write('modules/hello/hello.component.tsx',
      "import 'react';\nimport 'foo';\nimport 'wslib';\nimport 'devlib';\nexport default 1;\n");

    // layout: hoisted react@18 at the root; foo has its own react@19 in a nested node_modules
    write('node_modules/react/package.json', pkgJson('react', '18.0.0'));
    write('node_modules/react/index.js', 'module.exports = 18;\n');
    write('node_modules/foo/package.json', pkgJson('foo', '1.0.0'));
    write('node_modules/foo/index.js', "require('react');\n");
    write('node_modules/foo/node_modules/react/package.json', pkgJson('react', '19.0.0'));
    write('node_modules/foo/node_modules/react/index.js', 'module.exports = 19;\n');
    write('node_modules/bar/package.json', pkgJson('bar', '1.0.0'));
    write('node_modules/bar/index.js', 'module.exports = 0;\n');
    write('node_modules/devlib/package.json', pkgJson('devlib', '1.0.0'));
    write('node_modules/devlib/index.js', 'module.exports = 0;\n');
    write('wslib/package.json', pkgJson('wslib', '1.0.0'));
    write('wslib/index.js', 'module.exports = 1;\n');

    write('package-lock.json', JSON.stringify({
      name: 'npm-fixture',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'npm-fixture',
          dependencies: { react: '^18', foo: '^1', wslib: '^1', bar: '^1' },
          devDependencies: { devlib: '^1' },
        },
        'node_modules/react': { version: '18.0.0' },
        'node_modules/foo': { version: '1.0.0', dependencies: { react: '^19' } },
        'node_modules/foo/node_modules/react': { version: '19.0.0' },
        'node_modules/bar': { version: '1.0.0' },
        'node_modules/devlib': { version: '1.0.0', dev: true },
        'node_modules/wslib': { resolved: 'wslib', link: true },
        wslib: { version: '1.0.0' },
      },
    }));

    dev = new PackagesResolver({
      fileSystem,
      catalog: scanCatalog({ fileSystem, root, frameworkDir, includeDev: true, log: (m) => warnings.push(m) }),
    });
  }, 120_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('hoisting, shadowing by nested node_modules, workspace link', () => {
    expect(dev.resolve('react', root),
      'hoisted react@18 — from the root node_modules').toBe(path.join(root, 'node_modules/react/index.js'));
    expect(dev.resolve('react', path.join(root, 'node_modules/foo')),
      'from foo its nested react@19 shadows the hoisted one — walk-up over lock keys')
      .toBe(path.join(root, 'node_modules/foo/node_modules/react/index.js'));
    expect(dev.resolve('wslib', root),
      'the `link: true` workspace alias dereferenced into the real directory').toBe(path.join(root, 'wslib', 'index.js'));
  });

  it('narrowing by the import scan works on the npm lock too', () => {
    assert.throws(() => dev.resolve('bar', root), (e) => e.code === 'MODULE_NOT_FOUND',
      'a declared but unimported package is narrowed out of the closure');
  });

  it('devDependencies policy applies to npm too (dev allows, prod explains)', () => {
    // devDependencies policy is manager-agnostic
    expect(dev.resolve('devlib', root)).toBe(path.join(root, 'node_modules/devlib/index.js'));
    expect(warnings.some((w) => w.includes('devlib') && w.includes('devDependencies')),
      `the dev scan must warn about an import from devDependencies, got: ${JSON.stringify(warnings)}`).toBe(true);
    const prod = new PackagesResolver({
      fileSystem,
      catalog: scanCatalog({ fileSystem, root, frameworkDir, includeDev: false }),
    });
    assert.throws(() => prod.resolve('devlib', root), (e) => e.code === 'DEV_DEPENDENCY');
  });
});
