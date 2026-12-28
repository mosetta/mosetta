import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDirectory } from '@mosetta/build/node';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { writeFiles } from './helpers/packageNativePalettesHarness.mjs';

// Exercise both dependency paths without downloading native binaries or requiring an installed image library.
async function compile(mode, source, { ssr = false, ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-emitted-imports-'));
  const manifest = {
    name: '@fixture/photo', version: '1.0.0', type: 'module',
    dependencies: { '@fixture/codec': '1.0.0' },
    exports: { './scale': ssr ? './tiles/scale/scale.component.tsx' : './tiles/scale/scale.server.ts' },
  };
  try {
    writeFiles(root, {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3, packages: { '': manifest, 'node_modules/@fixture/codec': { version: '1.0.0' } },
      }),
      'node_modules/@fixture/codec/package.json': JSON.stringify({
        name: '@fixture/codec', version: '1.0.0', exports: { '.': './index.cjs', './backend.node': './backend.cjs' },
      }),
      'node_modules/@fixture/codec/index.cjs': 'module.exports = require("./loader.cjs")',
      'node_modules/@fixture/codec/loader.cjs': 'module.exports = require("child_process").spawn',
      'node_modules/@fixture/codec/backend.cjs': 'module.exports = require("node:worker_threads").Worker',
      ...(ssr ? {
        'tiles/scale/scale.component.tsx': 'export default { Component() { return null; } };',
        'tiles/scale/scale.script.tsx': 'export default {};',
        'tiles/scale/scale.ssr.tsx': source,
      } : { 'tiles/scale/scale.server.ts': source }),
    });
    fs.writeFileSync(path.join(root, 'tiles/scale/scale.wasm'), Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
    return await buildDirectory(root, { mode, engine: await createEsbuildEngine(), ...options });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe.each(['development', 'production'])('server import diagnostics in %s', (mode) => {
  it.each([
    ['direct ESM', 'import { Worker } from "node:worker_threads"; export default Worker', 'node:worker_threads'],
    ['transitive CommonJS', 'import codec from "@fixture/codec"; export default codec', 'node:child_process'],
    ['transitive backend', 'import codec from "@fixture/codec/backend.node"; export default codec', 'node:worker_threads'],
    ['dynamic literal', 'export default () => import("node:worker_threads")', 'node:worker_threads'],
  ])('reports the external builtin before evaluation for %s', async (_description, source, dependency) => {
    let evaluated = false;
    await expect(compile(mode, source, { evaluate() { evaluated = true; } })).rejects.toMatchObject({
      code: 'FORBIDDEN_IMPORT', fatal: true, message: expect.stringContaining(`@fixture/photo@1.0.0/scale/server (server): imports "${dependency}"`),
    });
    expect(evaluated).toBe(false);
  });

  it('checks the linked SSR graph too', async () => {
    await expect(compile(mode, 'import binding from "@fixture/codec/backend.node"; export default binding', { ssr: true }))
      .rejects.toThrow(/FORBIDDEN_IMPORT.*\(ssr\).*node:worker_threads/);
  });

  it('checks final hook additions even though the linker excludes banners from its imports', async () => {
    const buildConfig = {
      esbuildOptions: (opts) => ({ ...opts, metafile: false, banner: { js: 'import"node:worker_threads";' } }),
    };
    await expect(compile(mode, 'export default {}', { buildConfig })).rejects.toThrow(/FORBIDDEN_IMPORT.*node:worker_threads/);
  });

  it('keeps static Wasm and ignores code samples in strings', async () => {
    const built = await compile(mode, `import wasm from './scale.wasm';
      export default { wasm, text: 'import "node:worker_threads"' };`);
    const base = 'private/@fixture/photo@1.0.0/scale/scale';
    expect(built.fs.get(`${base}.server.mjs`)).toContain('./scale.wasm');
    expect(JSON.parse(built.fs.get(`${base}.server.json`)).assets).toContain('scale.wasm');
    expect(built.fs.get(`${base}.wasm`)).toHaveLength(8);
  });
});
