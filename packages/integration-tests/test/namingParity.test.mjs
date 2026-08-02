// The canonical name encoder exists twice — @distrojs/runtime naming.js (build side,
// plain JS bundled into bootstrap) and @distrojs/server-action/core (browser/isolate side, TS). This
// test PINS their agreement until the encoders unify (known tech debt).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fullModuleName } from '../../build/src/moduleName.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE_ENTRY = path.resolve(here, '..', '..', 'server-action', 'src', 'core', 'core.ts');

describe('naming parity (core vs cli encoders)', () => {
  let tmp = '';
  let core = null;

  beforeAll(async () => {
    const bundle = await esbuild.build({
      entryPoints: [CORE_ENTRY],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      write: false,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-naming-'));
    const modFile = path.join(tmp, 'core.mjs');
    fs.writeFileSync(modFile, bundle.outputFiles[0].text);
    core = await import(pathToFileURL(modFile).href);
  }, 120_000);

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('core fullServerModuleId === cli fullModuleName(type=server)', () => {
    const cases = [
      { namespace: 'distrojs-editor', name: 'content', version: '0.0.1' },
      { namespace: 'renderfx', name: 'store', version: '1.2.3-beta.4' },
      { namespace: 'a-b_c', name: 'x9', version: '2026.06.30+build.7' },
    ];
    for (const c of cases) {
      const expected = fullModuleName({ ...c, type: 'server' });
      const actual = core.fullServerModuleId(c);
      expect(actual, `encoders disagree for ${JSON.stringify(c)}`).toBe(expected);
    }
  });

  it('serverActionRoute is canonical + origin-absolute', () => {
    expect(
      core.serverActionRoute('_ns_x_t_server_n_y_v_1', 'doIt'),
      'route is origin-absolute (leading slash)',
    ).toBe('/api/server-action/_ns_x_t_server_n_y_v_1/doIt');
  });
});
