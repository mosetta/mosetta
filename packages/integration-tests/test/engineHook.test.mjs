// The framework ships a single engine (wasm), and `mosetta.engine.mjs` is an escape hatch
// for a developer who values speed (native rollup+esbuild) or needs their own build stack. We test
// exactly the hatch contract: the hook loads, its engine WORKS (a build on it yields the same
// artifacts), and an invalid shape is rejected with a clear error instead of failing deep inside
// the build.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEngine } from '../../cli/src/engineLoader.mjs';
import { build } from '../../build/src/build.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(here, 'fixtures', 'renderapp');
const wasmEnginePath = path.resolve(here, '..', '..', 'cli', 'src', 'wasmEngine.mjs');

describe('engine hook (mosetta.engine.mjs escape hatch)', () => {
  let hookRoot = '';

  function writeHook(body) {
    fs.writeFileSync(path.join(hookRoot, 'mosetta.engine.mjs'), body);
  }

  beforeAll(() => {
    hookRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-engine-hook-')));
  }, 120_000);

  afterAll(() => {
    if (hookRoot) fs.rmSync(hookRoot, { recursive: true, force: true });
  });

  it('no mosetta.engine.mjs → the framework default (wasm)', async () => {
    // no file → the framework default (wasm), unconditionally
    const engine = await loadEngine(hookRoot);
    for (const k of ['rollup', 'transform', 'bundle']) {
      expect(typeof engine[k], `default engine provides ${k}`).toBe('function');
    }
  });

  it('hook works: build goes through it and artifacts are byte-equal to default', async () => {
    // hook PRESENT: wrap the default and count calls — proves the build goes through it
    const counterFile = path.join(hookRoot, 'calls.json');
    writeHook(`import { createWasmEngine } from ${JSON.stringify(wasmEnginePath)};
import fs from 'node:fs';

export default async function engine({ mode }) {
  const base = await createWasmEngine();
  const calls = { mode, rollup: 0, transform: 0, bundle: 0 };
  const bump = (k) => {
    calls[k]++;
    fs.writeFileSync(${JSON.stringify(counterFile)}, JSON.stringify(calls));
  };
  return {
    rollup: (o) => (bump('rollup'), base.rollup(o)),
    transform: (c, o) => (bump('transform'), base.transform(c, o)),
    bundle: (o) => (bump('bundle'), base.bundle(o)),
  };
}
`);
    const messages = [];
    const engine = await loadEngine(hookRoot, { mode: 'production', log: (m) => messages.push(m) });
    expect(messages.some((m) => m.includes('mosetta.engine.mjs')), 'hook load announced in the log').toBe(true);

    const viaHook = await build(appRoot, { ...nodeBinding, engine, log: () => {} });
    const viaDefault = await build(appRoot, { ...nodeBinding, log: () => {} });

    const calls = JSON.parse(fs.readFileSync(counterFile, 'utf8'));
    expect(calls.mode, 'factory received the build mode').toBe('production');
    for (const k of ['rollup', 'transform', 'bundle']) {
      expect(calls[k] > 0, `build went through the hook: ${k} was called (${calls[k]})`).toBe(true);
    }
    // the hook is a wrapper, so artifacts MUST be identical — otherwise the hatch silently breaks the protocol
    expect(viaHook.fs.files.size, 'same artifact set').toBe(viaDefault.fs.files.size);
    let diffs = 0;
    for (const [rel, c] of viaDefault.fs.files) {
      if (Buffer.compare(Buffer.from(viaHook.fs.get(rel)), Buffer.from(c)) !== 0) diffs++;
    }
    expect(diffs, `artifacts via hook diverged in ${diffs} files`).toBe(0);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('invalid hook shape → clear error at load time (file + what is missing)', async () => {
    // invalid shape: error AT LOAD, naming the file — not a failure deep inside the build
    writeHook('export default { rollup: 1 };\n');
    await assert.rejects(() => loadEngine(hookRoot),
      (e) => e.message.includes('mosetta.engine.mjs') && e.message.includes('factory'),
      'a non-factory is rejected with the file named');

    writeHook('export default () => ({ rollup: () => {} });\n');
    await assert.rejects(() => loadEngine(hookRoot),
      (e) => e.message.includes('transform') && e.message.includes('bundle'),
      'an incomplete engine is rejected listing what is missing');
  });
});
