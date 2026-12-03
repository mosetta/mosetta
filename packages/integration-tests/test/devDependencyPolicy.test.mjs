// devDependencies policy. The prod closure sees only dependencies —
// importing a devDep from product code fails with an EXPLANATION ("move it to dependencies"),
// not a bare "not found". Dev allows it (devDependencies live in devDeps) but warns during the
// scan. A synthetic distribution with its own lockfile — exactly like devReload simulates
// an install: the lockfile, not the disk, is the truth about what is installed.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../cli/src/host/nodeFileSystem.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { resolveSpecifier } from '../../build/src/specifiers.mjs';

describe('devDependencies policy', () => {
  const fileSystem = new NodeFileSystem();

  let root = '';
  let frameworkDir = '';
  let prodResolver = null;

  function write(rel, body) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-devdep-')));
    frameworkDir = root; // the framework layer does not participate in this test

    write('package.json', '{"name":"devdep-fixture","version":"1.0.0"}\n');
    write('modules/hello/hello.component.tsx', "import { X } from 'devlib';\nexport default X;\n");
    write('devlib/package.json', '{"name":"devlib","version":"1.0.0","type":"module","exports":{".":"./devlib.js"}}\n');
    write('devlib/devlib.js', 'export const X = 1;\n');
    write('pnpm-lock.yaml',
      'lockfileVersion: \'9.0\'\n'
      + 'importers:\n'
      + '  .:\n'
      + '    devDependencies:\n'
      + '      devlib:\n'
      + '        specifier: link:devlib\n'
      + '        version: link:devlib\n');
  }, 120_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('dev: devDep resolves, but the scan warns about the future prod failure', () => {
    const warnings = [];
    const devCatalog = scanCatalog({ fileSystem, root, frameworkDir, includeDev: true, log: (m) => warnings.push(m) });
    const devResolver = new PackagesResolver({ fileSystem, catalog: devCatalog });
    expect(devResolver.resolve('devlib', root), 'the dev closure resolves devDependencies')
      .toBe(path.join(root, 'devlib', 'devlib.js'));
    expect(
      warnings.some((w) => w.includes('devlib') && w.includes('devDependencies')),
      `the scan must warn about an import from devDependencies, got: ${JSON.stringify(warnings)}`,
    ).toBe(true);
  });

  it('prod: importing a devDep fails with the "move it to dependencies" recipe', () => {
    const prodCatalog = scanCatalog({ fileSystem, root, frameworkDir, includeDev: false });
    prodResolver = new PackagesResolver({ fileSystem, catalog: prodCatalog });
    assert.throws(() => prodResolver.resolve('devlib', root),
      (e) => e.code === 'DEV_DEPENDENCY' && e.message.includes('devDependencies') && e.message.includes('move the package to dependencies'),
      'prod resolve must fail with an explanation, not a bare MODULE_NOT_FOUND');
  });

  // ...and through resolveSpecifier it is FATAL, not a warn-skip: a hole in the closure is worse than a failure
  it('resolveSpecifier fails the build instead of silently dropping the package from the closure', () => {
    assert.throws(() => resolveSpecifier(fileSystem, prodResolver, 'devlib', root, () => {}),
      (e) => e.code === 'DEV_DEPENDENCY',
      'resolveSpecifier must not swallow a devDep as an ordinary skip');
  });
});
