// Verification: load a built module + its full dependency closure through real SystemJS,
// using the runtime resolve hook with a late-bound base. Proves the graph links & executes.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { installResolver } from '@mosetta/runtime/resolver';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('dependency closure via SystemJS', () => {
  let outDir = '';
  let System = null;
  let distro = '';

  beforeAll(async () => {
    // self-sufficient: build own dist into tmp (previously leaned on renderHeadless's dist — a
    // hidden inter-test dependency that breaks under concurrency and on a fresh clone)
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-'));
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
    distro = path.join(outDir, 'public');

    const require = createRequire(import.meta.url);
    require('systemjs/dist/system-node.cjs');
    require('systemjs/dist/extras/named-register.js'); // artifacts are NAMED registers (SSR stage 1)
    System = globalThis.System;

    const base = pathToFileURL(distro).href.replace(/\/?$/, '/'); // injected base (== loader's distributive root)
    installResolver(System, { base });
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('links & executes the full closure — hello default.Component is a function', async () => {
    const helloFull = '_ns_renderfx_t_component_n_hello_v_0_0_1';
    const helloUrl = pathToFileURL(path.join(distro, 'modules', helloFull, `${helloFull}.js`)).href;

    const hello = await System.import(helloUrl);
    expect(hello.default, 'hello DEFAULT-exports its module').toBeTruthy();
    expect(typeof hello.default.Component, 'default.Component is a function').toBe('function');
    expect(typeof hello.default.defaultSettings, 'default.defaultSettings is a function').toBe('function');
  });
});
