// Engine hook (`mosetta.engine.mjs` escape hatch): defaults to native esbuild in Node
// (`{ transform, bundle }`), allows wrapping or swapping the engine (e.g. esbuild-wasm), and
// rejects invalid shapes at load time.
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
const esbuildEnginePath = path.resolve(here, '..', '..', 'cli', 'src', 'esbuildEngine.mjs');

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

  it('no mosetta.engine.mjs → the framework default ({ transform, bundle })', async () => {
    const engine = await loadEngine(hookRoot);
    for (const k of ['transform', 'bundle']) {
      expect(typeof engine[k], `default engine provides ${k}`).toBe('function');
    }
  });

  it('hook works: build goes through it and artifacts are byte-equal to default', async () => {
    const counterFile = path.join(hookRoot, 'calls.json');
    writeHook(`import { createEsbuildEngine } from ${JSON.stringify(esbuildEnginePath)};
import fs from 'node:fs';

export default async function engine({ mode }) {
  const base = await createEsbuildEngine();
  const calls = { mode, transform: 0, bundle: 0 };
  const bump = (k) => {
    calls[k]++;
    fs.writeFileSync(${JSON.stringify(counterFile)}, JSON.stringify(calls));
  };
  return {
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
    expect(calls.bundle > 0, `build went through the hook: bundle was called (${calls.bundle})`).toBe(true);
    expect(viaHook.fs.files.size, 'same artifact set').toBe(viaDefault.fs.files.size);
    let diffs = 0;
    for (const [rel, c] of viaDefault.fs.files) {
      if (Buffer.compare(Buffer.from(viaHook.fs.get(rel)), Buffer.from(c)) !== 0) diffs++;
    }
    expect(diffs, `artifacts via hook diverged in ${diffs} files`).toBe(0);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('invalid hook shape → clear error at load time (file + what is missing)', async () => {
    writeHook('export default { bundle: 1 };\n');
    await assert.rejects(() => loadEngine(hookRoot),
      (e) => e.message.includes('mosetta.engine.mjs') && e.message.includes('factory'),
      'a non-factory is rejected with the file named');

    writeHook('export default () => ({});\n');
    await assert.rejects(() => loadEngine(hookRoot),
      (e) => e.message.includes('transform') && e.message.includes('bundle'),
      'an incomplete engine is rejected listing what is missing');
  });
});
