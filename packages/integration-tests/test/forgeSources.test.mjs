// A build FROM SOURCES in the build container (apps/builder/sources.mjs): a palette's own files laid
// out, its dependencies installed (here: the workspace's, in place of the registry), its types
// checked, and the palette built by the build its dependencies name (@mosetta/build/node) — a
// failure said by the step it stopped at, the lock an install wrote handed back.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { writeTar } from '../../tar/src/tar.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { buildSources } from '../../../apps/builder/sources.mjs';
import { STORE_INDEX_KEY, readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// laid out among the fixtures: the workspace's packages resolve there, as a registry install would
const fixtures = path.join(here, 'fixtures');
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const text = (value) => (typeof value === 'string' ? value : decoder.decode(value));

const PALETTE = {
  'package.json': JSON.stringify({
    name: '@fixture/forgefx',
    version: '0.0.1',
    private: true,
    exports: { './*': './tiles/*/*.component.tsx' },
    mosetta: {},
  }),
  'tiles/hello/hello.component.tsx': [
    "import { defineComponentSide } from '@mosetta/react';",
    '',
    'export default defineComponentSide({',
    '  Component() {',
    '    return <p>hello from the forge</p>;',
    '  },',
    '});',
    '',
  ].join('\n'),
};

const bodyOf = (files, extra = []) => writeTar([
  ...Object.entries(files).map(([name, data]) => ({ name: `sources/${name}`, data: encoder.encode(data) })),
  ...extra,
]);

const fine = () => Promise.resolve({ ok: true, output: '' });
const leftovers = () => fs.readdirSync(fixtures).filter((name) => name.startsWith('mosetta-forge-'));

describe('a build from a palette\'s sources', () => {
  let engine = null;

  beforeAll(async () => {
    engine = await createEsbuildEngine();
  }, 60_000);

  it('lays the palette out and builds it with the build its dependencies name', async () => {
    const result = await buildSources(bodyOf(PALETTE), { engine, install: fine, typecheck: fine, workdir: fixtures });
    expect(result.ok, result.output).toBe(true);
    const files = new Map(result.files);
    const catalog = readThreeTierCatalogFromMemFs(files, 'public');
    const hello = catalog.find((entry) => entry.id === '@fixture/forgefx@0.0.1/hello/component');
    expect(hello, 'the palette\'s tile in its descriptor').toBeTruthy();
    expect(hello.integrity).toMatch(/^sha256-/);
    expect(text(files.get('public/@fixture/forgefx@0.0.1/hello/hello.component.js'))).toContain('hello from the forge');
    expect(files.has(`public/${STORE_INDEX_KEY}`)).toBe(true);
    expect(files.has(`private/${STORE_INDEX_KEY}`)).toBe(true);
    expect(result.lock, 'the install wrote no lock').toBeNull();
    expect(leftovers(), 'the palette\'s folder is gone').toEqual([]);
  }, 120_000);

  it('a check builds all the same and gives no files; every stage says how long it took', async () => {
    const options = { name: 'options.json', data: encoder.encode(JSON.stringify({ mode: 'production', check: true })) };
    const checked = await buildSources(bodyOf(PALETTE, [options]), { engine, install: fine, typecheck: fine, workdir: fixtures });
    expect(checked.ok, checked.output).toBe(true);
    expect(checked.files).toEqual([]);
    expect(Object.keys(checked.times)).toEqual(['install', 'typecheck', 'build']);
    const broken = await buildSources(bodyOf({ ...PALETTE, 'tiles/hello/hello.component.tsx': 'export default {' }, [options]), { engine, install: fine, typecheck: fine, workdir: fixtures });
    expect(broken).toMatchObject({ ok: false, stage: 'build' });
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it('a step that fails says where it stopped; the lock an install wrote comes back', async () => {
    const failed = await buildSources(bodyOf(PALETTE), { engine, install: () => Promise.resolve({ ok: false, output: 'ERR_PNPM_FETCH_404 nope' }), typecheck: fine, workdir: fixtures });
    expect(failed).toMatchObject({ ok: false, stage: 'install', output: 'ERR_PNPM_FETCH_404 nope' });
    const writesLock = (dir) => {
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      return Promise.resolve({ ok: true, output: '' });
    };
    const typed = await buildSources(bodyOf(PALETTE), { engine, install: writesLock, typecheck: () => Promise.resolve({ ok: false, output: "hello.component.tsx(5,12): error TS2322: Type 'number' is not assignable to type 'string'." }), workdir: fixtures });
    expect(typed.ok).toBe(false);
    expect(typed.stage).toBe('typecheck');
    expect(typed.output).toContain('TS2322');
    expect(typed.lock).toBe("lockfileVersion: '9.0'\n");
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it('takes no path outside the palette, and no sources without a package.json', async () => {
    await expect(buildSources(bodyOf({ ...PALETTE, '../escape.txt': 'x' }), { engine, install: fine, typecheck: fine, workdir: fixtures })).rejects.toThrow(/not a path inside the palette/);
    await expect(buildSources(bodyOf({ ...PALETTE, 'node_modules/x/index.js': 'x' }), { engine, install: fine, typecheck: fine, workdir: fixtures })).rejects.toThrow(/not a path inside the palette/);
    const { 'package.json': _dropped, ...without } = PALETTE;
    expect(await buildSources(bodyOf(without), { engine, install: fine, typecheck: fine, workdir: fixtures })).toEqual({ ok: false, stage: 'sources', output: 'the sources have no package.json' });
    expect(leftovers()).toEqual([]);
  }, 60_000);
});
