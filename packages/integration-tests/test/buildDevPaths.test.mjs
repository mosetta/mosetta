import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';

it('keeps development modules and private maps identical across workspace and external app roots', async () => {
  const source = path.join(import.meta.dirname, 'fixtures', 'renderapp');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'build-repro-'));
  try {
    const copy = path.join(fs.realpathSync(temp), 'nested', 'deep', 'site');
    fs.cpSync(source, copy, { recursive: true });
    // Reuse the exact installed packages, including inherited edges of the fixture workspace.
    const { catalog } = nodeBinding.resolver;
    const ancestors = Object.keys(catalog.edges)
      .filter(dir => dir === source || source.startsWith(dir + path.sep))
      .sort((a, b) => a.length - b.length);
    const dependencies = Object.assign({}, ...ancestors.map(dir => catalog.edges[dir]));
    const resolver = new PackagesResolver({
      fileSystem: nodeBinding.fileSystem,
      catalog: { ...catalog, edges: { ...catalog.edges, [copy]: dependencies } },
    });
    const options = { ...nodeBinding, mode: 'development', log: () => {} };
    const left = await build(source, options);
    const right = await build(copy, { ...options, resolver });
    const keys = state => [...state.fs.files.keys()].filter(key => /\.(m?js|map|css|wasm)$/.test(key)).sort();
    const files = keys(left);
    expect(keys(right)).toEqual(files);
    for (const suffix of ['loader.js', '.component.js', '.ssr.mjs', '.server.mjs', '.server.mjs.map']) {
      expect(files.some(key => key.endsWith(suffix)), suffix).toBe(true);
    }
    const changed = files.filter(key => !Buffer.from(left.fs.get(key)).equals(Buffer.from(right.fs.get(key))));
    expect(changed).toEqual([]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, COLD_BUILD_TIMEOUT);
