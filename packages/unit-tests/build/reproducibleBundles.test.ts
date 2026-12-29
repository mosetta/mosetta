import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactCache } from '../../build/src/artifactCache.mjs';
import { buildDependency } from '../../build/src/buildDependencies.mjs';
import { build } from '../../build/src/build.mjs';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { packageDirOf, PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { frameworkFileOf, frameworkResolutions } from '@mosetta/build/node';
import { DEPS_INDEX_KEY, STORE_INDEX_KEY } from '@mosetta/runtime/catalog';

const nodeFS = new NodeFileSystem();
const repoRoot = path.resolve(import.meta.dirname, '../../..');
const frameworkDir = packageDirOf(nodeFS, frameworkFileOf('@mosetta/build')) ?? repoRoot;
const enginePromise = createEsbuildEngine();
const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FixtureOptions {
  prefix: string;
  subpath: string[];
  reverseOrder?: boolean;
  mtimeMs?: number;
  overrides?: Record<string, string>;
}

const BASE_FILES: Array<[string, string]> = [
  ['tiles/page/page.component.tsx', `
    import { defineRootComponentSide } from '@mosetta/react';
    import { defaultReactRoot } from '@mosetta/react/start';
    export default defineRootComponentSide(defaultReactRoot);
  `],
  ['tiles/page/page.script.ts', `
    import { startAndMount } from '@mosetta/react/start';
    void startAndMount();
  `],
  ['tiles/page/ssrLabel.ts', `
    export function ssrLabel(name: string): string {
      return \`ssr-v1:\${name}\`;
    }
  `],
  ['tiles/page/page.ssr.tsx', `
    import { createElement } from 'react';
    import { renderToStaticMarkup } from 'react-dom/server.edge';
    import { ssrLabel } from './ssrLabel';

    export default {
      render(name: string) {
        return renderToStaticMarkup(createElement('main', null, ssrLabel(name)));
      },
    };
  `],
  ['tiles/widget/format.ts', `
    export function formatBadge(text: string): string {
      return \`[badge-v1:\${text}]\`;
    }
  `],
  ['tiles/widget/widget.component.tsx', `
    import { createElement } from 'react';
    import { defineComponentSide } from '@mosetta/react';
    import { formatBadge } from './format';

    export default defineComponentSide({
      Component() {
        return createElement('span', null, formatBadge('hello'));
      },
      defaultSettings() {
        return { label: 'hello' };
      },
    });
  `],
  ['tiles/widget/widgetCommon.ts', `
    import { ServerActionToken } from '@mosetta/server-action/core';
    export const echoToken = new ServerActionToken<{ text: string }, { echoed: string }>({
      actionName: 'echo',
    });
  `],
  ['tiles/widget/widget.server.ts', `
    import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
    import type { ICreateSchema } from '@mosetta/server-action/server';
    import { echoToken } from './widgetCommon';

    @DiServerAction(echoToken, { readOnly: true })
    class EchoAction extends ServerAction<{ text: string }, { echoed: string }> {
      authorize() { return true; }
      createSchema({ builder }: ICreateSchema) { return builder.object({ text: builder.string() }); }
      async action({ text }: { text: string }) { return { echoed: \`action-v1:\${text}\` }; }
    }

    export default defineServerSide({ services: [EchoAction] });
  `],
];

function makeFixture({ prefix, subpath, reverseOrder = false, mtimeMs, overrides = {} }: FixtureOptions) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(tempRoot);
  const dir = path.join(tempRoot, ...subpath);
  fs.mkdirSync(dir, { recursive: true });

  const entries: Array<[string, string]> = [
    ['package.json', JSON.stringify({
      name: 'repro-demo',
      version: '1.0.0',
      type: 'module',
      mosetta: { title: 'Repro Demo' },
      exports: {
        './*': './tiles/*/*.component.tsx',
      },
      dependencies: {
        react: '19.2.0',
        'react-dom': '19.2.0',
        '@mosetta/react': '0.0.60',
        '@mosetta/server-action': '0.0.60',
      },
    }, null, 2)],
    ['package-lock.json', JSON.stringify({
      name: 'repro-demo',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: { '': { name: 'repro-demo', version: '1.0.0' } },
    }, null, 2)],
    ...BASE_FILES.map(([rel, body]): [string, string] => [rel, overrides[rel] ?? body]),
  ];

  const ordered = reverseOrder ? [...entries].reverse() : entries;
  for (const [rel, body] of ordered) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
    if (mtimeMs !== undefined) {
      const ts = new Date(mtimeMs);
      fs.utimesSync(abs, ts, ts);
    }
  }

  const nmDir = path.join(dir, 'node_modules');
  const nmMosettaDir = path.join(nmDir, '@mosetta');
  fs.mkdirSync(nmMosettaDir, { recursive: true });
  fs.symlinkSync(path.resolve(repoRoot, 'packages/build/node_modules/react'), path.join(nmDir, 'react'));
  fs.symlinkSync(path.resolve(repoRoot, 'packages/build/node_modules/react-dom'), path.join(nmDir, 'react-dom'));
  fs.symlinkSync(path.resolve(repoRoot, 'packages/build/node_modules/scheduler'), path.join(nmDir, 'scheduler'));
  fs.symlinkSync(path.resolve(repoRoot, 'node_modules/@mosetta/react'), path.join(nmMosettaDir, 'react'));
  fs.symlinkSync(path.resolve(repoRoot, 'node_modules/@mosetta/server-action'), path.join(nmMosettaDir, 'server-action'));

  const catalog = {
    ...scanCatalog({ fileSystem: nodeFS, root: dir, frameworkDir, includeDev: false, log: () => undefined }),
    framework: frameworkResolutions(),
  };
  const resolver = new PackagesResolver({ fileSystem: nodeFS, catalog });
  return { tempRoot, dir, realDir: fs.realpathSync(dir), resolver };
}

async function buildFixture(fixture: ReturnType<typeof makeFixture>) {
  return build(fixture.dir, {
    mode: 'production',
    fileSystem: nodeFS,
    resolver: fixture.resolver,
    engine: await enginePromise,
    frameworkDir,
    evaluate: evaluateModule,
    log: () => undefined,
  });
}

function asBytes(content: unknown): Buffer {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content);
  throw new Error(`Unexpected artifact content type: ${typeof content}`);
}

function sha256Sri(content: unknown): string {
  return `sha256-${crypto.createHash('sha256').update(asBytes(content)).digest('base64')}`;
}

function parseJson<T>(content: unknown): T {
  return JSON.parse(asBytes(content).toString('utf8')) as T;
}

function forbiddenPathTokens(
  fixtureA: ReturnType<typeof makeFixture>,
  fixtureB: ReturnType<typeof makeFixture>,
): string[] {
  return [
    fixtureA.tempRoot,
    fixtureA.dir,
    fixtureA.realDir,
    fixtureB.tempRoot,
    fixtureB.dir,
    fixtureB.realDir,
    'workspace-alpha',
    'workspace-beta-longer',
    'mosetta-repro-a-',
    'mosetta-repro-b-',
    repoRoot,
    fs.realpathSync(repoRoot),
    os.homedir(),
  ].filter((token, idx, arr) => typeof token === 'string' && token.length > 1 && arr.indexOf(token) === idx);
}

const TARGET_ARTIFACTS = [
  {
    label: 'browser page component',
    id: 'repro-demo@1.0.0/page/component',
    jsKey: `public/${artifactKeyOf('repro-demo@1.0.0/page/component', 'js')}`,
    jsonKey: `public/${artifactKeyOf('repro-demo@1.0.0/page/component', 'json')}`,
    mapKey: `private/${artifactKeyOf('repro-demo@1.0.0/page/component', 'js')}.map`,
    manifestKey: 'public/repro-demo@1.0.0/manifest.json',
  },
  {
    label: 'browser page script',
    id: 'repro-demo@1.0.0/page/script',
    jsKey: `public/${artifactKeyOf('repro-demo@1.0.0/page/script', 'js')}`,
    jsonKey: `public/${artifactKeyOf('repro-demo@1.0.0/page/script', 'json')}`,
    mapKey: `private/${artifactKeyOf('repro-demo@1.0.0/page/script', 'js')}.map`,
    manifestKey: 'public/repro-demo@1.0.0/manifest.json',
  },
  {
    label: 'browser widget component',
    id: 'repro-demo@1.0.0/widget/component',
    jsKey: `public/${artifactKeyOf('repro-demo@1.0.0/widget/component', 'js')}`,
    jsonKey: `public/${artifactKeyOf('repro-demo@1.0.0/widget/component', 'json')}`,
    mapKey: `private/${artifactKeyOf('repro-demo@1.0.0/widget/component', 'js')}.map`,
    manifestKey: 'public/repro-demo@1.0.0/manifest.json',
  },
  {
    label: 'server action monolith',
    id: 'repro-demo@1.0.0/widget/server',
    jsKey: `private/${artifactKeyOf('repro-demo@1.0.0/widget/server')}`,
    jsonKey: `private/${artifactKeyOf('repro-demo@1.0.0/widget/server', 'json')}`,
    mapKey: `private/${artifactKeyOf('repro-demo@1.0.0/widget/server')}.map`,
    manifestKey: 'private/repro-demo@1.0.0/manifest.json',
  },
  {
    label: 'SSR monolith',
    id: 'repro-demo@1.0.0/page/ssr',
    jsKey: `private/${artifactKeyOf('repro-demo@1.0.0/page/ssr')}`,
    jsonKey: `private/${artifactKeyOf('repro-demo@1.0.0/page/ssr', 'json')}`,
    mapKey: `private/${artifactKeyOf('repro-demo@1.0.0/page/ssr')}.map`,
    manifestKey: 'private/repro-demo@1.0.0/manifest.json',
  },
] as const;

const LOADER_KEY = 'public/repro-demo@1.0.0/page/loader.js';

describe('PM-0176 reproducible SSR, server action, and browser JS bundles', () => {
  it('builds development dependencies with identical JS and private map labels across project depths', async () => {
    const a = makeFixture({ prefix: 'mosetta-repro-a-', subpath: ['app'] });
    const b = makeFixture({ prefix: 'mosetta-repro-b-', subpath: ['nested', 'deep', 'app'] });
    const engine = await enginePromise;
    for (const [full, file] of [
      ['deps/scheduler@0.27.0', 'packages/build/node_modules/scheduler/index.js'],
      ['deps/react-dom@19.2.0/client', 'packages/build/node_modules/react-dom/client.js'],
      ['deps/example@1.0.0', 'packages/core/src/errors/appError.ts'],
    ] as const) {
      const resolvedFile = fs.realpathSync(path.join(repoRoot, file));
      // Compare a symlinked entry against the canonical package directory.
      const linked = file.startsWith('packages/build/node_modules/')
        ? path.join(a.realDir, path.relative('packages/build', file))
        : resolvedFile;
      const emit = (fixture: typeof a) => buildDependency(nodeFS, {
        full, resolvedFile: fixture === a ? linked : resolvedFile, sourceBase: fixture.realDir, resolver: fixture.resolver, engine, mode: 'development',
      });
      const [left, right] = await Promise.all([emit(a), emit(b)]);
      expect(sha256Sri(left.jsCode), full).toBe(sha256Sri(right.jsCode));
      expect(left.jsCode).not.toContain('//# sourceMappingURL=');
      expect(left.map).toEqual(right.map);
      if (file.endsWith('.ts')) expect(JSON.parse(left.map).sources).toContain(file);
    }
  });

  it('keeps the app working directory for custom dependency hooks', async () => {
    const fixture = makeFixture({ prefix: 'mosetta-repro-plugins-', subpath: ['nested', 'app'] });
    const seen: unknown[] = [];
    await buildDependency(nodeFS, {
      full: 'deps/scheduler@0.27.0',
      resolvedFile: fs.realpathSync(path.join(repoRoot, 'packages/build/node_modules/scheduler/index.js')),
      sourceBase: fixture.realDir, resolver: fixture.resolver, engine: await enginePromise,
      buildConfig: {
        esbuildOptions(options: { absWorkingDir?: string; outdir?: string }) {
          seen.push([options.absWorkingDir, options.outdir]);
          return options;
        },
      },
    });
    expect(seen).toEqual([[fixture.realDir, '.']]);
  });

  it('keeps private source maps out of the loader and factories when hooks request linked or inline maps', async () => {
    const fixture = makeFixture({ prefix: 'repro-maps-', subpath: ['app'] });
    const base = await buildFixture(fixture);
    for (const setting of ['plugin', 'inline', 'both', true]) {
      const { fs: files } = await build(fixture.dir, {
        mode: 'production', fileSystem: nodeFS, resolver: fixture.resolver, engine: await enginePromise,
        frameworkDir, evaluate: evaluateModule, log: () => undefined,
        buildConfig: {
          stamp: 'map-hook',
          plugins: () => setting === 'plugin' ? [{
            name: 'map-setting',
            setup({ initialOptions }: { initialOptions: { sourcemap?: string } }) {
              initialOptions.sourcemap = 'inline';
            },
          }] : [],
          esbuildOptions(options: { sourcemap?: string | boolean; outdir?: string }) {
            if (setting === 'plugin') return options;
            if (setting === 'inline') delete options.outdir;
            if (setting === true) return { ...options, sourcemap: setting };
            options.sourcemap = setting;
          },
        },
      });
      for (const key of [LOADER_KEY, ...TARGET_ARTIFACTS.flatMap(({ jsKey, mapKey }) => [jsKey, mapKey])]) {
        expect(asBytes(files.get(key)).equals(asBytes(base.fs.get(key))), key).toBe(true);
      }
    }
  });

  it('preserves application strings that resemble map directives at the end of generated JS', async () => {
    const literal = '//# sourceMappingURL=example.map';
    const fixture = makeFixture({
      prefix: 'repro-map-literal-', subpath: ['app'],
      overrides: { 'tiles/page/page.ssr.tsx': 'globalThis.label = "' + literal + '";' },
    });
    const result = await buildFixture(fixture);
    const js = asBytes(result.fs.get(TARGET_ARTIFACTS[4].jsKey)).toString();
    expect(js).toContain(literal);
  });

  it('keeps generated loader and default SSR hooks local to a build even with matching stamps', async () => {
    const outputs = [];
    for (const label of ['FIRST_BUILD', 'SECOND_BUILD']) {
      const fixture = makeFixture({ prefix: 'repro-hooks-', subpath: ['app'] });
      fs.unlinkSync(path.join(fixture.dir, 'tiles/page/page.ssr.tsx'));
      const result = await build(fixture.dir, {
        mode: 'production', fileSystem: nodeFS, resolver: fixture.resolver, engine: await enginePromise,
        frameworkDir, evaluate: evaluateModule, log: () => undefined,
        buildConfig: {
          stamp: 'same-stamp',
          esbuildOptions(options: { banner?: { js?: string } }, { target }: { target: string }) {
            if (target !== 'loader' && target !== 'ssr') return options;
            return { ...options, banner: { js: `/* ${label} */\n${options.banner?.js ?? ''}` } };
          },
        },
      });
      const ssr = artifactKeyOf('repro-demo@1.0.0/page/ssr');
      outputs.push([LOADER_KEY, `private/${ssr}`].map((key) => asBytes(result.fs.get(key)).toString('utf8').slice(0, 24)));
    }
    expect(outputs[0].every((text) => text.includes('FIRST_BUILD'))).toBe(true);
    expect(outputs[1].every((text) => text.includes('SECOND_BUILD')), JSON.stringify(outputs)).toBe(true);
  });

  it('refreshes default SSR when a custom grain appears and tracks its inherited config', async () => {
    const fixture = makeFixture({ prefix: 'ssr-edit-', subpath: ['app'] });
    const page = path.join(fixture.dir, 'tiles/page/page.ssr.tsx');
    fs.unlinkSync(page);
    const cache = new ArtifactCache(nodeFS);
    const readSsr = async (store: ArtifactCache) => {
      const result = await build(fixture.dir, {
        mode: 'production', fileSystem: nodeFS, resolver: fixture.resolver, engine: await enginePromise,
        frameworkDir, evaluate: evaluateModule, cache: store, log: () => undefined,
      });
      return sha256Sri(result.fs.get(TARGET_ARTIFACTS[4].jsKey));
    };
    const inherited = path.join(fixture.tempRoot, 'options.json');
    fs.writeFileSync(path.join(fixture.dir, 'tsconfig.json'), '{"extends":"../options.json"}');
    fs.writeFileSync(inherited, '{"compilerOptions":{"experimentalDecorators": true}}');
    const base = await readSsr(cache);
    const otherExtension = page.replace(/tsx$/, 'ts');
    fs.writeFileSync(otherExtension, 'export default { render(){ return "other-extension" } };');
    const alternate = await readSsr(cache);
    expect(alternate).not.toBe(base);
    expect(alternate).toBe(await readSsr(new ArtifactCache(nodeFS)));
    fs.unlinkSync(otherExtension);
    fs.writeFileSync(page, `
      import { Label } from './ssrLabel.js';
      export default { render() { return new Label().value; } };
    `);
    fs.writeFileSync(path.join(fixture.dir, 'tiles/page/ssrLabel.ts'), `
      function mark() {}
      @mark
      export class Label { value = 'hello'; }
    `);
    const first = await readSsr(cache);
    expect(first).not.toBe(base);
    expect(first).toBe(await readSsr(new ArtifactCache(nodeFS)));
    fs.writeFileSync(inherited, '{"compilerOptions":{"experimentalDecorators": false}}');
    fs.utimesSync(inherited, new Date(0), new Date(0));
    const second = await readSsr(cache);
    expect(second).not.toBe(first);
    expect(second).toBe(await readSsr(new ArtifactCache(nodeFS)));
    const direct = path.join(fixture.dir, 'tiles/page/ssrLabel.js');
    fs.writeFileSync(direct, 'export class Label { value = "direct-js"; }');
    const preferred = await readSsr(cache);
    expect(preferred).not.toBe(second);
    expect(preferred).toBe(await readSsr(new ArtifactCache(nodeFS)));
    fs.unlinkSync(page);
    expect(await readSsr(cache)).toBe(base);
    expect(await readSsr(new ArtifactCache(nodeFS))).toBe(base);
  });

  it('ignores ambient TypeScript options but respects explicit project inheritance in SSR', async () => {
    const render = async (legacy: boolean, extend: boolean) => {
      const fixture = makeFixture({
        prefix: 'repro-ts-', subpath: ['app'],
        overrides: {
          'tiles/page/page.ssr.tsx': `
            import { Label } from './ssrLabel.js';
            export default { render() { return new Label().value; } };
          `,
          'tiles/page/ssrLabel.ts': `
            function mark() {}
            @mark
            export class Label { value = 'hello'; }
          `,
        },
      });
      fs.writeFileSync(path.join(fixture.tempRoot, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { experimentalDecorators: legacy, useDefineForClassFields: !legacy },
      }));
      if (extend) fs.writeFileSync(path.join(fixture.dir, 'tsconfig.json'), '{"extends":"../tsconfig.json"}');
      const result = await buildFixture(fixture);
      const target = TARGET_ARTIFACTS.find((entry) => entry.label === 'SSR monolith')!;
      return sha256Sri(result.fs.get(target.jsKey));
    };
    const ambient = await render(false, false);
    expect(await render(true, false)).toBe(ambient);
    expect(await render(true, true)).not.toBe(await render(false, true));
  });

  it('produces byte-identical JS, SRI, and manifests without path leaks or sourceMappingURL across different absolute directories and creation orders', async () => {
    const fixtureA = makeFixture({
      prefix: 'mosetta-repro-a-',
      subpath: ['workspace-alpha'],
      reverseOrder: false,
      mtimeMs: Date.UTC(2024, 0, 10, 12, 0, 0),
    });
    const fixtureB = makeFixture({
      prefix: 'mosetta-repro-b-',
      subpath: ['nested', 'deep', 'workspace-beta-longer'],
      reverseOrder: true,
      mtimeMs: Date.UTC(2026, 5, 15, 18, 30, 0),
    });

    const [snapA, snapB] = await Promise.all([
      buildFixture(fixtureA),
      buildFixture(fixtureB),
    ]);

    const keysA = [...snapA.fs.files.keys()].sort();
    const keysB = [...snapB.fs.files.keys()].sort();
    expect(keysA).toEqual(keysB);

    const forbiddenTokens = forbiddenPathTokens(fixtureA, fixtureB);

    // Browser loader JS
    const loaderA = snapA.fs.get(LOADER_KEY);
    const loaderB = snapB.fs.get(LOADER_KEY);
    expect(loaderA).toBeDefined();
    expect(loaderB).toBeDefined();
    expect(asBytes(loaderA).equals(asBytes(loaderB))).toBe(true);
    const loaderText = asBytes(loaderA).toString('utf8');
    expect(loaderText).not.toMatch(/sourceMappingURL/);
    for (const token of forbiddenTokens) {
      expect(loaderText, `${LOADER_KEY} leaked "${token}"`).not.toContain(token);
    }

    // Browser JS, server action, and SSR bundles: bytes, SRI, sourceMappingURL, path leaks
    for (const target of TARGET_ARTIFACTS) {
      const jsA = snapA.fs.get(target.jsKey);
      const jsB = snapB.fs.get(target.jsKey);
      const jsonA = snapA.fs.get(target.jsonKey);
      const jsonB = snapB.fs.get(target.jsonKey);

      expect(jsA, `missing ${target.jsKey} in build A`).toBeDefined();
      expect(jsB, `missing ${target.jsKey} in build B`).toBeDefined();
      expect(jsonA, `missing ${target.jsonKey} in build A`).toBeDefined();
      expect(jsonB, `missing ${target.jsonKey} in build B`).toBeDefined();

      expect(asBytes(jsA).equals(asBytes(jsB)), `${target.label} JS bytes diverged`).toBe(true);
      expect(asBytes(jsonA).equals(asBytes(jsonB)), `${target.label} descriptor JSON bytes diverged`).toBe(true);

      const jsTextA = asBytes(jsA).toString('utf8');
      expect(jsTextA, `${target.label} JS still contains sourceMappingURL`).not.toMatch(/sourceMappingURL/);

      const expectedSri = sha256Sri(jsA);
      expect(sha256Sri(jsB)).toBe(expectedSri);

      const descA = parseJson<{ id: string; integrity?: string }>(jsonA);
      const descB = parseJson<{ id: string; integrity?: string }>(jsonB);
      expect(descA.integrity, `${target.label} descriptor SRI mismatch`).toBe(expectedSri);
      expect(descB.integrity, `${target.label} descriptor B SRI mismatch`).toBe(expectedSri);

      const manifestA = parseJson<{ entities: Array<{ id: string; integrity?: string }> }>(snapA.fs.get(target.manifestKey));
      const manifestB = parseJson<{ entities: Array<{ id: string; integrity?: string }> }>(snapB.fs.get(target.manifestKey));
      expect(manifestA.entities.find((e) => e.id === target.id)?.integrity).toBe(expectedSri);
      expect(manifestB.entities.find((e) => e.id === target.id)?.integrity).toBe(expectedSri);

      const descTextA = asBytes(jsonA).toString('utf8');
      for (const token of forbiddenTokens) {
        expect(jsTextA, `${target.jsKey} leaked "${token}"`).not.toContain(token);
        expect(descTextA, `${target.jsonKey} leaked "${token}"`).not.toContain(token);
      }
    }

    // Top-level release manifests and indexes
    for (const key of [
      `public/${STORE_INDEX_KEY}`,
      `public/${DEPS_INDEX_KEY}`,
      'public/repro-demo@1.0.0/manifest.json',
      `private/${STORE_INDEX_KEY}`,
      'private/repro-demo@1.0.0/manifest.json',
    ]) {
      const a = snapA.fs.get(key);
      const b = snapB.fs.get(key);
      expect(a, `missing ${key} in build A`).toBeDefined();
      expect(b, `missing ${key} in build B`).toBeDefined();
      expect(asBytes(a).equals(asBytes(b)), `${key} bytes diverged`).toBe(true);
      const text = asBytes(a).toString('utf8');
      for (const token of forbiddenTokens) {
        expect(text, `${key} leaked "${token}"`).not.toContain(token);
      }
    }
  });

  it('produces byte-identical sourcemaps without host or temp path leaks for browser JS, server action, and SSR', async () => {
    const fixtureA = makeFixture({
      prefix: 'mosetta-repro-a-',
      subpath: ['workspace-alpha'],
      reverseOrder: false,
      mtimeMs: Date.UTC(2024, 0, 10, 12, 0, 0),
    });
    const fixtureB = makeFixture({
      prefix: 'mosetta-repro-b-',
      subpath: ['nested', 'deep', 'workspace-beta-longer'],
      reverseOrder: true,
      mtimeMs: Date.UTC(2026, 5, 15, 18, 30, 0),
    });

    const [snapA, snapB] = await Promise.all([
      buildFixture(fixtureA),
      buildFixture(fixtureB),
    ]);

    const forbiddenTokens = forbiddenPathTokens(fixtureA, fixtureB);
    const issues: string[] = [];

    for (const target of TARGET_ARTIFACTS) {
      const mapA = snapA.fs.get(target.mapKey);
      const mapB = snapB.fs.get(target.mapKey);
      expect(mapA, `missing ${target.mapKey} in build A`).toBeDefined();
      expect(mapB, `missing ${target.mapKey} in build B`).toBeDefined();

      const bytesA = asBytes(mapA);
      const bytesB = asBytes(mapB);
      if (!bytesA.equals(bytesB)) {
        issues.push(`${target.mapKey}: bytes diverged (${bytesA.length} vs ${bytesB.length})`);
      }

      const mapTextA = bytesA.toString('utf8');
      const parsedMap = JSON.parse(mapTextA) as {
        version: number;
        sources: string[];
        sourceRoot?: string;
        mappings: string;
      };
      expect(parsedMap.version).toBe(3);
      expect(Array.isArray(parsedMap.sources)).toBe(true);
      expect(parsedMap.sources.length).toBeGreaterThan(0);
      expect(typeof parsedMap.mappings).toBe('string');
      expect(parsedMap.mappings.length).toBeGreaterThan(0);

      if (parsedMap.sourceRoot && path.isAbsolute(parsedMap.sourceRoot)) {
        issues.push(`${target.mapKey}: absolute sourceRoot "${parsedMap.sourceRoot}"`);
      }
      for (const src of parsedMap.sources) {
        if (src.startsWith('<') || /^[a-z][a-z0-9+.-]*:/i.test(src)) continue;
        if (path.isAbsolute(src) || src.startsWith('/') || src.startsWith('..') || src.includes('\\')) {
          issues.push(`${target.mapKey}: non-portable source "${src}"`);
          break;
        }
      }
      for (const token of forbiddenTokens) {
        if (mapTextA.includes(token)) {
          issues.push(`${target.mapKey}: leaked host/temp path "${token}"`);
          break;
        }
      }
    }

    expect(issues).toEqual([]);
  });

  it('changes output bytes, SRI, and sourcemaps when browser JS, server action, or SSR source code changes while preserving untouched artifacts', async () => {
    const baseline = makeFixture({
      prefix: 'mosetta-repro-base-',
      subpath: ['baseline'],
    });
    const modified = makeFixture({
      prefix: 'mosetta-repro-mod-',
      subpath: ['other', 'modified'],
      overrides: {
        'tiles/widget/format.ts': `
          export function formatBadge(text: string): string {
            return \`[badge-v2:\${text}]\`;
          }
        `,
        'tiles/widget/widget.server.ts': `
          import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
          import type { ICreateSchema } from '@mosetta/server-action/server';
          import { echoToken } from './widgetCommon';

          @DiServerAction(echoToken, { readOnly: true })
          class EchoAction extends ServerAction<{ text: string }, { echoed: string }> {
            authorize() { return true; }
            createSchema({ builder }: ICreateSchema) { return builder.object({ text: builder.string() }); }
            async action({ text }: { text: string }) { return { echoed: \`action-v2:\${text}\` }; }
          }

          export default defineServerSide({ services: [EchoAction] });
        `,
        'tiles/page/ssrLabel.ts': `
          export function ssrLabel(name: string): string {
            return \`ssr-v2:\${name}\`;
          }
        `,
      },
    });

    const [baseSnap, modSnap] = await Promise.all([
      buildFixture(baseline),
      buildFixture(modified),
    ]);

    const changedTargets = [
      TARGET_ARTIFACTS[2],
      TARGET_ARTIFACTS[3],
      TARGET_ARTIFACTS[4],
    ];

    for (const target of changedTargets) {
      const baseJs = asBytes(baseSnap.fs.get(target.jsKey));
      const modJs = asBytes(modSnap.fs.get(target.jsKey));
      expect(baseJs.equals(modJs), `${target.label} JS bytes must change on code edit`).toBe(false);

      const baseSri = parseJson<{ integrity: string }>(baseSnap.fs.get(target.jsonKey)).integrity;
      const modSri = parseJson<{ integrity: string }>(modSnap.fs.get(target.jsonKey)).integrity;
      expect(baseSri).toBe(sha256Sri(baseJs));
      expect(modSri).toBe(sha256Sri(modJs));
      expect(modSri, `${target.label} SRI must change on code edit`).not.toBe(baseSri);

      const baseMap = asBytes(baseSnap.fs.get(target.mapKey));
      const modMap = asBytes(modSnap.fs.get(target.mapKey));
      expect(baseMap.equals(modMap), `${target.label} sourcemap must change on code edit`).toBe(false);
    }

    // Untouched browser artifacts remain byte-identical with the same SRI
    for (const untouched of [TARGET_ARTIFACTS[0], TARGET_ARTIFACTS[1]]) {
      expect(asBytes(baseSnap.fs.get(untouched.jsKey)).equals(asBytes(modSnap.fs.get(untouched.jsKey)))).toBe(true);
      expect(asBytes(baseSnap.fs.get(untouched.jsonKey)).equals(asBytes(modSnap.fs.get(untouched.jsonKey)))).toBe(true);
      expect(asBytes(baseSnap.fs.get(untouched.mapKey)).equals(asBytes(modSnap.fs.get(untouched.mapKey)))).toBe(true);
    }
  });
});
