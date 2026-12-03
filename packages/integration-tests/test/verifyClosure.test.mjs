// Verification: load a built module + its full dependency closure through `@mosetta/runtime/loader`,
// using the runtime resolver with a late-bound base. Proves the graph links & executes.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { createFileModuleLoader } from './harness/fileLoader.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('dependency closure via factory module loader', () => {
  let outDir = '';
  let moduleLoader = null;
  let distro = '';

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-'));
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
    distro = path.join(outDir, 'public');

    const base = pathToFileURL(distro).href.replace(/\/?$/, '/');
    moduleLoader = createFileModuleLoader({ base });
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('links & executes the full closure — hello default.Component is a function', async () => {
    const helloFull = '@fixture/renderapp@0.0.1/hello/component';
    const helloUrl = pathToFileURL(path.join(distro, artifactKeyOf(helloFull))).href;

    const hello = await moduleLoader.import(helloUrl);
    expect(hello.default, 'hello DEFAULT-exports its module').toBeTruthy();
    expect(typeof hello.default.Component, 'default.Component is a function').toBe('function');
    expect(typeof hello.default.defaultSettings, 'default.defaultSettings is a function').toBe('function');
  });
});
