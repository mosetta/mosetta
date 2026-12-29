import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cssScopeClass } from '@mosetta/core/naming';
import { tileScopeClass as reactTileScopeClass } from '../../react/src/utils/tileReference';
import { processCss } from '../../build/src/css.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import {
  discoverModulesIn,
  discoverRoots,
  discoverRouterModulesIn,
  discoverServerModulesIn,
  discoverTilesIn,
  readManifest,
} from '../../build/src/discovery.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { scanCatalog, scanToolingCatalog } from '../../build/src/scanner.mjs';
import {
  artifactKeyOf,
  entityDirOf,
  fullTileName,
  tileScopeClass,
} from '../../build/src/moduleName.mjs';
import {
  ReleaseRefused,
  checkPaletteBuild,
  frameworkFreeShape,
  moduleCodeKey,
  moduleIdOf,
  planRelease,
  release,
  releasePlan,
  sriOf,
} from '../../build/src/release.mjs';
import { atBuiltVersions, build, serviceOf, workbenchOf } from '../../build/src/build.mjs';
import { declareAtomicReleaseStore, RELEASE_STORE_CONTRACT_KEY } from '../../stores/src/releaseContract.mjs';

function createMemStore(initial: Record<string, { body: string | Uint8Array; etag?: string }> = {}) {
  const objects = new Map<string, { body: Uint8Array; etag: string }>();
  let seq = 1;
  for (const [k, v] of Object.entries(initial)) {
    const body = typeof v.body === 'string' ? new TextEncoder().encode(v.body) : v.body;
    objects.set(k, { body, etag: v.etag ?? `"etag-${seq++}"` });
  }
  return {
    objects,
    get: (key: string) => {
      const hit = objects.get(key);
      const response = hit ? new Response(hit.body as BodyInit, { headers: { etag: hit.etag } }) : new Response(null, { status: 404 });
      return Promise.resolve(key === RELEASE_STORE_CONTRACT_KEY ? declareAtomicReleaseStore(response) : response);
    },
    put: (key: string, body: string | Uint8Array, opts: { ifNoneMatch?: string; ifMatch?: string } = {}) => {
      const existing = objects.get(key);
      if (opts.ifNoneMatch === '*' && existing) return Promise.resolve(new Response(null, { status: 412 }));
      if (opts.ifMatch && (!existing || existing.etag !== opts.ifMatch)) return Promise.resolve(new Response(null, { status: 412 }));
      const etag = `"etag-${seq++}"`;
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
      objects.set(key, { body: bytes, etag });
      return Promise.resolve(new Response(null, { status: 200, headers: { etag } }));
    },
  };
}

function collectSideCatalog(
  files: Map<string, string | Uint8Array>,
  side: 'public' | 'private',
): Array<{ id: string; [key: string]: unknown }> {
  const byId = new Map<string, { id: string; [key: string]: unknown }>();
  const indexRaw = files.get(`${side}/index.json`);
  if (typeof indexRaw === 'string') {
    const index = JSON.parse(indexRaw) as { palettes?: Record<string, { versions?: string[] }> };
    for (const [pkg, info] of Object.entries(index.palettes ?? {})) {
      for (const ver of info.versions ?? []) {
        const mRaw = files.get(`${side}/${pkg}@${ver}/manifest.json`);
        if (typeof mRaw !== 'string') continue;
        const manifest = JSON.parse(mRaw) as { entities?: Array<{ id: string; [key: string]: unknown }> };
        for (const mod of manifest.entities ?? []) byId.set(mod.id, mod);
      }
    }
  }
  const depsRaw = files.get(`${side}/deps/index.json`);
  if (typeof depsRaw === 'string') {
    const depsIdx = JSON.parse(depsRaw) as { entries?: Record<string, { id: string; [key: string]: unknown }> };
    for (const dep of Object.values(depsIdx.entries ?? {})) byId.set(dep.id, dep);
  }
  return [...byId.values()];
}

function toReleaseInput(built: { fs: { files: Map<string, string | Uint8Array>; get: (k: string) => string | Uint8Array | undefined } }) {
  const pubFiles: string[] = [];
  const privFiles: string[] = [];
  for (const rel of built.fs.files.keys()) {
    if (rel.startsWith('public/')) pubFiles.push(rel.slice('public/'.length));
    else if (rel.startsWith('private/')) privFiles.push(rel.slice('private/'.length));
  }
  const encoder = new TextEncoder();
  return {
    catalogs: {
      public: collectSideCatalog(built.fs.files, 'public'),
      private: collectSideCatalog(built.fs.files, 'private'),
    },
    files: { public: pubFiles, private: privFiles },
    read: (side: string, key: string) => {
      const raw = built.fs.get(`${side}/${key}`);
      if (raw === undefined) return Promise.resolve(null);
      return Promise.resolve(typeof raw === 'string' ? encoder.encode(raw) : new Uint8Array(raw));
    },
  };
}

function makeMemFs(files: Record<string, string>) {
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    normalized[path.posix.normalize(k)] = v;
  }
  return {
    exists: (p: string) => {
      const n = path.posix.normalize(p);
      return n in normalized || Object.keys(normalized).some((f) => f.startsWith(`${n}/`));
    },
    isDirectory: (p: string) => {
      const n = path.posix.normalize(p);
      const prefix = n === '/' ? '/' : `${n}/`;
      return Object.keys(normalized).some((f) => f.startsWith(prefix));
    },
    readFile: (p: string, encoding?: string | null) => {
      const n = path.posix.normalize(p);
      if (!(n in normalized)) throw new Error(`ENOENT: ${n}`);
      const content = normalized[n];
      return encoding === 'utf8' ? content : Buffer.from(content, 'utf8');
    },
    readJson: (p: string) => JSON.parse(normalized[path.posix.normalize(p)]),
    readDir: (dir: string) => {
      const n = path.posix.normalize(dir);
      const prefix = n === '/' ? '/' : `${n}/`;
      const entries = new Map<string, boolean>();
      for (const f of Object.keys(normalized)) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        const head = rest.split('/')[0];
        if (!head) continue;
        entries.set(head, entries.get(head) || rest.includes('/'));
      }
      return [...entries].map(([name, isDirectory]) => ({ name, isDirectory }));
    },
    realPath: (p: string) => path.posix.normalize(p),
    mtimeMs: () => 1,
  };
}

describe('@mosetta/build package-native manifest & exports discovery', () => {
  it('validates package.json#mosetta and rejects forbidden legacy fields and host URLs', () => {
    const fs = makeMemFs({
      '/app/package.json': JSON.stringify({
        name: '@acme/site',
        version: '1.0.0',
        mosetta: { title: 'Acme Site', excludeLibraries: ['@mosetta/editor'] },
      }),
      '/bad-brand/package.json': JSON.stringify({
        name: '@acme/bad',
        version: '1.0.0',
        mosetta: { brand: 'bad' },
      }),
      '/bad-url/package.json': JSON.stringify({
        name: '@acme/url',
        version: '1.0.0',
        mosetta: { source: 'https://api.mosetta.dev/x' },
      }),
    });

    expect(readManifest(fs, '/app')).toMatchObject({
      namespace: '@acme/site',
      mosetta: { title: 'Acme Site', excludeLibraries: ['@mosetta/editor'] },
    });
    expect(() => readManifest(fs, '/bad-brand')).toThrow(/forbidden/);
    expect(() => readManifest(fs, '/bad-url')).toThrow(/host URLs/);
  });

  it('discovers all 3 exports forms, adjacent facets, non-tile filtering, explicit/null precedence, and router refusal', () => {
    const fs = makeMemFs({
      '/kit/package.json': JSON.stringify({
        name: '@mosetta/blog-kit',
        version: '0.0.6',
        exports: {
          '.': './src/index.ts',
          './types': './src/types.ts',
          './secret': null,
          './card': './tiles/card/card.component.tsx',
          './post-list': {
            'mosetta:component': './src/postList/view.tsx',
            'mosetta:editor': './src/postList/inspector.tsx',
            'mosetta:server': './src/postList/actions.ts',
            'mosetta:styles': './src/postList/styles.css',
            'mosetta:settings': './src/postList/settings.ts',
            'mosetta:ssr': './src/postList/ssr.tsx',
            default: './src/postList/view.tsx',
          },
          './override': './custom/override.component.tsx',
          './*': './tiles/*/index.component.tsx',
        },
        mosetta: { title: 'Blog kit' },
      }),
      '/kit/src/index.ts': 'export const helper = 1;',
      '/kit/src/types.ts': 'export interface IX { a: number; }',
      '/kit/tiles/card/card.component.tsx': 'export default {};',
      '/kit/tiles/card/card.editor.tsx': 'export default {};',
      '/kit/tiles/card/card.styles.css': '.card { color: red; }',
      '/kit/tiles/card/card.settings.ts': 'export const settings = {};',
      '/kit/src/postList/view.tsx': 'export default {};',
      '/kit/src/postList/inspector.tsx': 'export default {};',
      '/kit/src/postList/actions.ts': 'export default {};',
      '/kit/src/postList/styles.css': '.list { display: grid; }',
      '/kit/src/postList/settings.ts': 'export const settings = {};',
      '/kit/src/postList/ssr.tsx': 'export default {};',
      '/kit/custom/override.component.tsx': 'export default {};',
      '/kit/tiles/override/index.component.tsx': 'export default {};',
      '/kit/tiles/secret/index.component.tsx': 'export default {};',
      '/kit/tiles/forms/button/index.component.tsx': 'export default {};',
      '/kit/tiles/forms/button/index.script.tsx': 'export default {};',
      '/kit/tiles/legacy/legacy.router.ts': 'export default {};',
    });

    const root = { dir: '/kit', namespace: '@mosetta/blog-kit', version: '0.0.6' };
    const tiles = discoverTilesIn(fs, root);
    expect(tiles.map((t: { name: string }) => t.name)).toEqual([
      'card',
      'forms/button',
      'override',
      'post-list',
    ]);

    const card = tiles.find((t: { name: string }) => t.name === 'card')!;
    expect(card.facets).toEqual({
      component: '/kit/tiles/card/card.component.tsx',
      editor: '/kit/tiles/card/card.editor.tsx',
      styles: '/kit/tiles/card/card.styles.css',
      settings: '/kit/tiles/card/card.settings.ts',
    });

    const override = tiles.find((t: { name: string }) => t.name === 'override')!;
    expect(override.facets.component).toBe('/kit/custom/override.component.tsx');

    const postList = tiles.find((t: { name: string }) => t.name === 'post-list')!;
    expect(postList.facets).toEqual({
      component: '/kit/src/postList/view.tsx',
      editor: '/kit/src/postList/inspector.tsx',
      server: '/kit/src/postList/actions.ts',
      styles: '/kit/src/postList/styles.css',
      settings: '/kit/src/postList/settings.ts',
      ssr: '/kit/src/postList/ssr.tsx',
    });

    const clientMods = discoverModulesIn(fs, root);
    expect(clientMods.map((m: { name: string; type: string }) => `${m.name}:${m.type}`)).toEqual([
      'card:component',
      'card:editor',
      'forms/button:component',
      'forms/button:script',
      'override:component',
      'post-list:component',
      'post-list:editor',
    ]);

    expect(discoverServerModulesIn(fs, root).map((m: { name: string }) => m.name)).toEqual(['post-list']);

    // Explicit router facet via exports is caught by discoverRouterModulesIn
    const fsRouter = makeMemFs({
      '/r/package.json': JSON.stringify({
        name: 'r-pkg',
        version: '0.0.1',
        exports: { './bad': './tiles/bad/bad.router.ts' },
      }),
      '/r/tiles/bad/bad.router.ts': 'export default {};',
    });
    expect(discoverRouterModulesIn(fsRouter, { dir: '/r', namespace: 'r-pkg', version: '0.0.1' })).toHaveLength(1);
  });

  it('auto-discovers mosetta dependencies via lockfile + packageDirFor without requiring "." export and honors excludeLibraries', () => {
    const fs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/site:',
        '    dependencies:',
        '      "@mosetta/ui-kit-react":',
        '        specifier: workspace:*',
        '        version: link:../../packages/ui-kit-react',
        '      "@mosetta/editor":',
        '        specifier: workspace:*',
        '        version: link:../../packages/editor',
        '      "@mosetta/core":',
        '        specifier: workspace:*',
        '        version: link:../../packages/core',
        '    devDependencies:',
        '      "@mosetta/dev-kit":',
        '        specifier: workspace:*',
        '        version: link:../../packages/dev-kit',
        '      lightningcss-wasm:',
        '        specifier: 1.0.0',
        '        version: 1.0.0',
      ].join('\n'),
      '/repo/apps/site/package.json': JSON.stringify({
        name: 'site',
        version: '0.1.0',
        dependencies: {
          '@mosetta/ui-kit-react': 'workspace:*',
          '@mosetta/editor': 'workspace:*',
          '@mosetta/core': 'workspace:*',
        },
        devDependencies: {
          '@mosetta/dev-kit': 'workspace:*',
        },
        mosetta: {
          title: 'Site',
          excludeLibraries: ['@mosetta/editor'],
          buildConfigWasm: { lightningcss: 'lightningcss-wasm' },
        },
      }),
      '/repo/apps/site/mosetta.build.mjs': 'export default {};',
      '/repo/packages/ui-kit-react/package.json': JSON.stringify({
        name: '@mosetta/ui-kit-react',
        version: '0.0.9',
        exports: { './button': './tiles/button/button.component.tsx' },
        mosetta: { title: 'UI Kit' },
      }),
      '/repo/packages/editor/package.json': JSON.stringify({
        name: '@mosetta/editor',
        version: '0.0.95',
        mosetta: { title: 'Editor' },
      }),
      '/repo/packages/core/package.json': JSON.stringify({
        name: '@mosetta/core',
        version: '0.0.44',
        exports: { '.': './src/core.ts' },
      }),
      '/repo/packages/dev-kit/package.json': JSON.stringify({
        name: '@mosetta/dev-kit',
        version: '0.0.2',
        mosetta: { title: 'Dev Kit' },
      }),
      '/repo/node_modules/.pnpm/lightningcss-wasm@1.0.0/node_modules/lightningcss-wasm/package.json': JSON.stringify({
        name: 'lightningcss-wasm',
        version: '1.0.0',
      }),
    });

    const devCatalog = scanCatalog({ fileSystem: fs, root: '/repo/apps/site', frameworkDir: '/repo/packages/core', includeDev: true });
    const devResolver = new PackagesResolver({ fileSystem: fs, catalog: devCatalog });
    expect(devResolver.packageDirFor('@mosetta/ui-kit-react', '/repo/apps/site')).toBe('/repo/packages/ui-kit-react');

    const devRoots = discoverRoots(fs, '/repo/apps/site', { resolver: devResolver, includeDev: true });
    expect(devRoots.map((r: { namespace: string; isDev: boolean }) => `${r.namespace}:${r.isDev}`)).toEqual([
      'site:false',
      '@mosetta/ui-kit-react:false',
      '@mosetta/dev-kit:true',
    ]);

    const prodCatalog = scanCatalog({ fileSystem: fs, root: '/repo/apps/site', frameworkDir: '/repo/packages/core', includeDev: false });
    const prodResolver = new PackagesResolver({ fileSystem: fs, catalog: prodCatalog });
    const prodRoots = discoverRoots(fs, '/repo/apps/site', { resolver: prodResolver, includeDev: false });
    expect(prodRoots.map((r: { namespace: string }) => r.namespace)).toEqual(['site', '@mosetta/ui-kit-react']);

    const tooling = scanToolingCatalog({ fileSystem: fs, root: '/repo/apps/site', frameworkDir: '/repo/packages/core' });
    expect(tooling.edges['/repo/apps/site']?.['lightningcss-wasm']).toContain('lightningcss-wasm');
  });

  it('produces valid CSS scope selectors matching @mosetta/react tileScopeClass and survives CSS minification', async () => {
    const id = fullTileName({ namespace: '@mosetta/blog-kit', type: 'component', name: 'forms/button', version: '0.0.6' });
    expect(id).toBe('@mosetta/blog-kit@0.0.6/forms/button/component');
    expect(tileScopeClass(id)).toBe(cssScopeClass(id));
    expect(tileScopeClass(id)).toBe(reactTileScopeClass('@mosetta/blog-kit@0.0.6/forms/button'));
    expect(tileScopeClass(id)).toMatch(/^m-[a-zA-Z0-9_-]+-[0-9a-f]{8}$/);

    const fs = makeMemFs({
      '/kit/tiles/button.styles.css': '.btn { color: #123456; }',
    });
    const engine = await createEsbuildEngine();
    const res = await processCss({
      fileSystem: fs,
      cssFiles: ['/kit/tiles/button.styles.css'],
      scopeClass: tileScopeClass(id),
      engine,
      mode: 'production',
    });
    expect(res.css).toContain(`.${tileScopeClass(id)} .btn{color:#123456}`);
  });

  it('handles canonical artifact keys, release parsing, frameworkFreeShape, checkPaletteBuild, and atBuiltVersions', () => {
    expect(entityDirOf('@mosetta/blog-kit@0.0.6/forms/button/component')).toBe('@mosetta/blog-kit@0.0.6/forms/button');
    expect(artifactKeyOf('@mosetta/blog-kit@0.0.6/forms/button/component', 'js')).toBe('@mosetta/blog-kit@0.0.6/forms/button/button.component.js');
    expect(artifactKeyOf('@mosetta/blog-kit@0.0.6/forms/button/component', 'css')).toBe('@mosetta/blog-kit@0.0.6/forms/button/button.styles.css');
    expect(artifactKeyOf('@mosetta/blog-kit@0.0.6/forms/button/editor', 'css')).toBe('@mosetta/blog-kit@0.0.6/forms/button/button.editor.css');
    expect(artifactKeyOf('@mosetta/blog-kit@0.0.6/forms/button/server')).toBe('@mosetta/blog-kit@0.0.6/forms/button/button.server.mjs');
    expect(artifactKeyOf('@mosetta/blog-kit@0.0.6/__palette__/distribution', 'json')).toBe('@mosetta/blog-kit@0.0.6/distribution.json');
    expect(artifactKeyOf('deps/@mosetta/runtime@0.0.44', 'js')).toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js');
    expect(artifactKeyOf('deps/@mosetta/runtime@0.0.44', 'json')).toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.json');
    expect(artifactKeyOf('deps/@mosetta/runtime@0.0.44', 'js.map')).toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js.map');
    expect(artifactKeyOf('deps/highlight.js@11.9.0', 'js')).toBe('deps/highlight.js@11.9.0/highlight.js@11.9.0.js');
    expect(artifactKeyOf('deps/pkg@1.0.0/index', 'js')).toBe('deps/pkg@1.0.0/index.js');
    expect(artifactKeyOf('deps/react@19.2.0/jsx-runtime', 'js')).toBe('deps/react@19.2.0/jsx-runtime.js');
    expect(artifactKeyOf('deps/dayjs@1.11.0/plugin/utc.css', 'css')).toBe('deps/dayjs@1.11.0/plugin/utc.css');
    expect(artifactKeyOf('deps/dayjs@1.11.0/plugin/utc.css', 'json')).toBe('deps/dayjs@1.11.0/plugin/utc.css.json');
    expect(artifactKeyOf('deps/mjs-lib@1.0.0/sub.mjs', 'js')).toBe('deps/mjs-lib@1.0.0/sub.mjs');
    expect(artifactKeyOf('deps/mjs-lib@1.0.0/sub.mjs', 'json')).toBe('deps/mjs-lib@1.0.0/sub.mjs.json');
    expect(artifactKeyOf('deps/mjs-lib@1.0.0/sub.mjs', 'js.map')).toBe('deps/mjs-lib@1.0.0/sub.mjs.map');
    expect(artifactKeyOf('deps/mjs-lib@1.0.0/sub.js', 'json')).toBe('deps/mjs-lib@1.0.0/sub.json');

    expect(moduleIdOf('modules.json')).toBeNull();
    expect(moduleIdOf('prefabs/@mosetta/blog-kit/hero.json')).toBeNull();
    expect(moduleIdOf('@mosetta/blog-kit@0.0.6/distribution.json')).toBe('@mosetta/blog-kit@0.0.6/__palette__/distribution');
    expect(moduleIdOf('@mosetta/blog-kit@0.0.6/forms/button/button.component.js')).toBe('@mosetta/blog-kit@0.0.6/forms/button/component');
    expect(moduleIdOf('@mosetta/blog-kit@0.0.6/forms/button/button.styles.css')).toBe('@mosetta/blog-kit@0.0.6/forms/button/component');
    expect(moduleIdOf('@mosetta/blog-kit@0.0.6/forms/button/button.server.mjs')).toBe('@mosetta/blog-kit@0.0.6/forms/button/server');
    expect(moduleIdOf('@acme/ui@1.0.0/forms/button/loader.js')).toBe('@acme/ui@1.0.0/forms/button/script');
    expect(moduleIdOf('@acme/ui@1.0.0/forms/button/component.js')).toBeNull();
    expect(moduleIdOf('@acme/ui@1.0.0/forms/button/styles.css')).toBeNull();
    expect(moduleIdOf('@acme/ui@1.0.0/forms/button/wrong.component.js')).toBeNull();
    expect(moduleIdOf('@acme/ui@1.0.0/forms/button/sub/logo.png')).toBeNull();
    expect(moduleIdOf('@acme/ui@1.0.0/forms/button/doc.md')).toBeNull();
    expect(moduleIdOf('@acme/ui@1.0.0/forms/button/button.ssr.js')).toBeNull();
    expect(moduleIdOf('@acme/ui@1.0.0/modules.json')).toBeNull();
    expect(moduleIdOf('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js')).toBe('deps/@mosetta/runtime@0.0.44');
    expect(moduleIdOf('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.json')).toBe('deps/@mosetta/runtime@0.0.44');
    expect(moduleIdOf('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js.map')).toBe('deps/@mosetta/runtime@0.0.44');
    expect(moduleIdOf('deps/@mosetta/runtime@0.0.44/@mosetta/runtime@0.0.44.js')).toBeNull();
    expect(moduleIdOf('deps/pkg@1.0.0/index.js')).toBe('deps/pkg@1.0.0/index');
    expect(moduleIdOf('deps/tiny-css-lib@1.2.0/font_e57609b8.woff2')).toBeNull();
    expect(moduleIdOf('deps/react@19.2.0/jsx-runtime.js')).toBe('deps/react@19.2.0/jsx-runtime');
    expect(moduleIdOf('deps/dayjs@1.11.0/plugin/utc.css')).toBe('deps/dayjs@1.11.0/plugin/utc.css');
    expect(moduleIdOf('deps/mjs-lib@1.0.0/sub.mjs')).toBe('deps/mjs-lib@1.0.0/sub.mjs');
    expect(moduleIdOf('deps/mjs-lib@1.0.0/sub.mjs.json')).toBe('deps/mjs-lib@1.0.0/sub.mjs');
    expect(moduleIdOf('deps/mjs-lib@1.0.0/sub.mjs.map')).toBe('deps/mjs-lib@1.0.0/sub.mjs');

    expect(moduleCodeKey('@mosetta/blog-kit@0.0.6/forms/button/server')).toBe('@mosetta/blog-kit@0.0.6/forms/button/button.server.mjs');
    expect(moduleCodeKey('deps/react@19.2.0/jsx-runtime')).toBe('deps/react@19.2.0/jsx-runtime.js');

    expect(frameworkFreeShape('["deps/@mosetta/runtime@0.0.44","deps/@mosetta/react@0.0.45/ssr","deps/react@19.2.0"]'))
      .toBe('["deps/@mosetta/runtime@*","deps/@mosetta/react@*/ssr","deps/react@19.2.0"]');

    expect(() => checkPaletteBuild({
      public: [
        { id: '@mosetta/blog-kit@0.0.6/__palette__/distribution', reference: { type: 'distribution' } },
        { id: '@mosetta/blog-kit@0.0.6/card/component', reference: { type: 'component' }, integrity: 'sha256-abc' },
        { id: 'deps/react@19.2.0', reference: { type: 'package' }, integrity: 'sha256-def' },
      ],
      private: [],
    }, '@mosetta/blog-kit')).not.toThrow();

    expect(() => checkPaletteBuild({
      public: [{ id: '@mosetta/other@0.0.1/card/component', reference: { type: 'component' }, integrity: 'sha256-abc' }],
      private: [],
    }, '@mosetta/blog-kit')).toThrow(/not a tile palette/);

    const plan = releasePlan([], [
      { id: '@mosetta/blog-kit@0.0.6/card/component', reference: { namespace: '@mosetta/blog-kit', version: '0.0.6', type: 'component' }, integrity: 'sha256-a' },
    ]);
    expect(plan.fresh.has('@mosetta/blog-kit@0.0.6/card/component')).toBe(true);

    const updatedTree = atBuiltVersions({
      root: {
        id: 'n1',
        reference: '@mosetta/ui-kit-react@0.0.1/forms/button',
        children: [
          { id: 'n2', reference: '@mosetta/ui-kit-react@live/card/prefab', children: [] },
          { id: 'n3', reference: '@mosetta/blog-kit@0.0.1/card/editor', children: [] },
        ],
      },
    }, new Map([['@mosetta/ui-kit-react', '0.0.9'], ['@mosetta/blog-kit', '0.0.6']]));

    expect(updatedTree.root.reference).toBe('@mosetta/ui-kit-react@0.0.9/forms/button');
    expect(updatedTree.root.children[0].reference).toBe('@mosetta/ui-kit-react@live/card/prefab');
    expect(updatedTree.root.children[1].reference).toBe('@mosetta/blog-kit@0.0.6/card/editor');

    expect(serviceOf({ grant: ['@media', '@mosetta/ui-kit-react', '@mosetta/ui-kit-react/forms/button'] })).toEqual({
      grant: ['@media', '@mosetta/ui-kit-react', '@mosetta/ui-kit-react/forms/button'],
    });
    expect(workbenchOf({ assistant: 'post-list.ask', tools: 'forms/button.run' })).toEqual({
      assistant: 'post-list.ask',
      tools: 'forms/button.run',
    });
  });

  it('rejects host URLs in homepage/repository, supports wildcard conditional editor/router exports, and propagates transitive excludeLibraries', () => {
    const fsUrls = makeMemFs({
      '/ok/package.json': JSON.stringify({
        name: '@acme/ok',
        version: '1.0.0',
        description: 'Compatible with mosetta.org sites',
        repository: { type: 'git', url: 'https://github.com/mosetta/mosetta.git', directory: 'packages/ok' },
        mosetta: { title: 'OK' },
      }),
      '/bad-home/package.json': JSON.stringify({
        name: '@acme/bad-home',
        version: '1.0.0',
        homepage: 'https://mosetta.dev/demo',
        mosetta: { title: 'Clean' },
      }),
      '/bad-repo/package.json': JSON.stringify({
        name: '@acme/bad-repo',
        version: '1.0.0',
        repository: { type: 'git', url: 'https://stage.mosetta.link/repo.git' },
      }),
    });
    expect(readManifest(fsUrls, '/ok').namespace).toBe('@acme/ok');
    expect(() => readManifest(fsUrls, '/bad-home')).toThrow(/host URLs/);
    expect(() => readManifest(fsUrls, '/bad-repo')).toThrow(/host URLs/);

    const fsWildcard = makeMemFs({
      '/ed/package.json': JSON.stringify({
        name: '@acme/ed',
        version: '1.0.0',
        exports: { './*': { 'mosetta:editor': './tiles/*/ed.tsx' } },
      }),
      '/ed/tiles/inspector/ed.tsx': 'export default {};',
      '/rt/package.json': JSON.stringify({
        name: '@acme/rt',
        version: '1.0.0',
        exports: { './*': { 'mosetta:router': './tiles/*/r.ts' } },
      }),
      '/rt/tiles/legacy/r.ts': 'export default {};',
      '/rt-mixed/package.json': JSON.stringify({
        name: '@acme/rt-mixed',
        version: '1.0.0',
        exports: { './*': { 'mosetta:component': './tiles/*/c.tsx', 'mosetta:router': './tiles/*/r.ts' } },
      }),
      '/rt-mixed/tiles/bar/c.tsx': 'export default {};',
      '/rt-mixed/tiles/foo/r.ts': 'export default {};',
    });
    const edTiles = discoverTilesIn(fsWildcard, { dir: '/ed', namespace: '@acme/ed', version: '1.0.0' });
    expect(edTiles).toHaveLength(1);
    expect(edTiles[0].name).toBe('inspector');
    expect(edTiles[0].facets.editor).toBe('/ed/tiles/inspector/ed.tsx');
    expect(discoverRouterModulesIn(fsWildcard, { dir: '/rt', namespace: '@acme/rt', version: '1.0.0' })).toHaveLength(1);
    const mixedRouters = discoverRouterModulesIn(fsWildcard, { dir: '/rt-mixed', namespace: '@acme/rt-mixed', version: '1.0.0' });
    expect(mixedRouters.map((m: { name: string }) => m.name)).toEqual(['foo']);

    const fsChain = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/app-a:',
        '    dependencies:',
        '      kit-b:',
        '        specifier: workspace:*',
        '        version: link:../../packages/kit-b',
        '  packages/kit-b:',
        '    dependencies:',
        '      kit-c:',
        '        specifier: workspace:*',
        '        version: link:../kit-c',
        '  packages/kit-c:',
        '    dependencies:',
        '      kit-d:',
        '        specifier: workspace:*',
        '        version: link:../kit-d',
      ].join('\n'),
      '/repo/apps/app-a/package.json': JSON.stringify({
        name: 'app-a',
        version: '1.0.0',
        dependencies: { 'kit-b': 'workspace:*' },
        mosetta: { title: 'App A' },
      }),
      '/repo/packages/kit-b/package.json': JSON.stringify({
        name: 'kit-b',
        version: '1.0.0',
        dependencies: { 'kit-c': 'workspace:*' },
        mosetta: { title: 'Kit B', excludeLibraries: ['kit-d'] },
      }),
      '/repo/packages/kit-c/package.json': JSON.stringify({
        name: 'kit-c',
        version: '1.0.0',
        dependencies: { 'kit-d': 'workspace:*' },
        mosetta: { title: 'Kit C' },
      }),
      '/repo/packages/kit-d/package.json': JSON.stringify({
        name: 'kit-d',
        version: '1.0.0',
        mosetta: { title: 'Kit D' },
      }),
    });
    const catalog = scanCatalog({ fileSystem: fsChain, root: '/repo/apps/app-a', frameworkDir: '/repo/packages/core', includeDev: false });
    const resolver = new PackagesResolver({ fileSystem: fsChain, catalog });
    const roots = discoverRoots(fsChain, '/repo/apps/app-a', { resolver, includeDev: false });
    expect(roots.map((r: { namespace: string }) => r.namespace)).toEqual(['app-a', 'kit-b', 'kit-c']);
  });

  it('uploads assets belonging to a fresh CSS dep entity even when the package JS entity is already known in the store', async () => {
    const cssBytes = new TextEncoder().encode('@font-face{src:url(./font_e57609b8.woff2)}');
    const fontBytes = new TextEncoder().encode('WOFF2-FONT');
    const cssIntegrity = await sriOf(cssBytes);
    const jsIntegrity = await sriOf('js-already-deployed');

    const existingPublicCatalog = [
      { id: 'deps/tiny-css-lib@1.2.0', reference: { type: 'package', specifier: 'tiny-css-lib', version: '1.2.0' }, assets: [], dependencies: [], integrity: jsIntegrity },
    ];
    const stores = {
      public: createMemStore({
        'index.json': { body: JSON.stringify({ version: 1, palettes: {} }), etag: '"pub-1"' },
        'deps/index.json': {
          body: JSON.stringify({ version: 1, entries: Object.fromEntries(existingPublicCatalog.map((e) => [e.id, e])) }),
          etag: '"pub-deps-1"',
        },
      }),
      private: createMemStore({
        'index.json': { body: JSON.stringify({ version: 1, palettes: {} }), etag: '"priv-1"' },
      }),
    };

    const builtFiles: Record<string, Uint8Array> = {
      'deps/tiny-css-lib@1.2.0/tiny-css-lib@1.2.0.js': new TextEncoder().encode('js-already-deployed'),
      'deps/tiny-css-lib@1.2.0/tiny-css-lib@1.2.0.json': new TextEncoder().encode('{}'),
      'deps/tiny-css-lib@1.2.0/styles.css': cssBytes,
      'deps/tiny-css-lib@1.2.0/styles.css.json': new TextEncoder().encode('{}'),
      'deps/tiny-css-lib@1.2.0/font_e57609b8.woff2': fontBytes,
    };

    const result = await release(stores, {
      catalogs: {
        public: [
          ...existingPublicCatalog,
          {
            id: 'deps/tiny-css-lib@1.2.0/styles.css',
            reference: { type: 'css', specifier: 'tiny-css-lib/styles.css', version: '1.2.0' },
            assets: ['styles.css', 'font_e57609b8.woff2'],
            dependencies: [],
            integrity: cssIntegrity,
          },
        ],
        private: [],
      },
      files: { public: Object.keys(builtFiles), private: [] },
      read: (side: string, key: string) => Promise.resolve(side === 'public' ? builtFiles[key] ?? null : null),
    });

    expect(result.fresh).toEqual(['tiny-css-lib/styles.css@1.2.0']);
    expect(stores.public.objects.has('deps/tiny-css-lib@1.2.0/styles.css')).toBe(true);
    expect(stores.public.objects.has('deps/tiny-css-lib@1.2.0/styles.css.json')).toBe(true);
    expect(stores.public.objects.has('deps/tiny-css-lib@1.2.0/font_e57609b8.woff2')).toBe(true);
    expect(stores.public.objects.has('deps/tiny-css-lib@1.2.0/tiny-css-lib@1.2.0.js')).toBe(false);
  });

  it('builds tile settings, tile telemetryEvents, and palette-level mosetta.telemetryEvents into catalog descriptors', async () => {
    const fs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/demo:',
        '    dependencies:',
        '      "@mosetta/settings":',
        '        specifier: workspace:*',
        '        version: link:../../packages/settings',
        '      "@mosetta/telemetry-core":',
        '        specifier: workspace:*',
        '        version: link:../../packages/telemetry-core',
      ].join('\n'),
      '/repo/packages/settings/package.json': JSON.stringify({
        name: '@mosetta/settings',
        version: '0.0.1',
        exports: { '.': './src/index.ts' },
      }),
      '/repo/packages/settings/src/index.ts': [
        'export const settingsOf = () => (schema: unknown) => schema;',
        'export const settingsJsonSchema = (s: { fields: Record<string, unknown> }) => ({',
        '  type: "object",',
        '  properties: s.fields,',
        '});',
      ].join('\n'),
      '/repo/packages/telemetry-core/package.json': JSON.stringify({
        name: '@mosetta/telemetry-core',
        version: '0.0.1',
        exports: { '.': './src/index.ts' },
      }),
      '/repo/packages/telemetry-core/src/index.ts': [
        'export const TelemetrySchemaValidator = {',
        '  defineEvent: (schema: unknown) => ({ schema }),',
        '  defineEvents: (items: unknown[]) => items,',
        '};',
      ].join('\n'),
      '/repo/apps/demo/package.json': JSON.stringify({
        name: '@acme/demo',
        version: '1.2.3',
        dependencies: {
          '@mosetta/settings': 'workspace:*',
          '@mosetta/telemetry-core': 'workspace:*',
        },
        exports: {
          './card': './tiles/card/card.component.tsx',
          './banner': {
            'mosetta:component': './src/banner/view.tsx',
            'mosetta:settings': './src/banner/settings.ts',
            'mosetta:events': './src/banner/events.ts',
          },
        },
        mosetta: {
          title: 'Demo Palette',
          telemetryEvents: './telemetry/shared.events.ts',
        },
      }),
      '/repo/apps/demo/tiles/card/card.component.tsx': 'export default function Card() { return null; }',
      '/repo/apps/demo/tiles/card/card.settings.ts': [
        'import { settingsOf } from \'@mosetta/settings\';',
        'export const settings = settingsOf()({ fields: { heading: { type: "string" } } });',
      ].join('\n'),
      '/repo/apps/demo/tiles/card/card.events.ts': [
        'import { TelemetrySchemaValidator } from \'@mosetta/telemetry-core\';',
        'export const telemetryEvents = TelemetrySchemaValidator.defineEvents([TelemetrySchemaValidator.defineEvent({ name: "card.clicked", fields: { id: { type: "string" } } })]);',
      ].join('\n'),
      '/repo/apps/demo/src/banner/view.tsx': 'export default function Banner() { return null; }',
      '/repo/apps/demo/src/banner/settings.ts': [
        'import { settingsOf } from \'@mosetta/settings\';',
        'export const settings = settingsOf()({ fields: { tone: { type: "string" } } });',
      ].join('\n'),
      '/repo/apps/demo/src/banner/events.ts': [
        'import { TelemetrySchemaValidator } from \'@mosetta/telemetry-core\';',
        'export const telemetryEvents = TelemetrySchemaValidator.defineEvents([TelemetrySchemaValidator.defineEvent({ name: "banner.shown", fields: { slot: { type: "string" } } })]);',
      ].join('\n'),
      '/repo/apps/demo/telemetry/shared.events.ts': [
        'import { TelemetrySchemaValidator } from \'@mosetta/telemetry-core\';',
        'export const telemetryEvents = TelemetrySchemaValidator.defineEvents([TelemetrySchemaValidator.defineEvent({ name: "demo.loaded", fields: { ok: { type: "boolean" } } })]);',
      ].join('\n'),
    });

    const catalog = scanCatalog({ fileSystem: fs, root: '/repo/apps/demo', frameworkDir: '/repo/packages/core', includeDev: false });
    const resolver = new PackagesResolver({ fileSystem: fs, catalog });
    const engine = await createEsbuildEngine();
    const evaluate = async (code: string) => import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);

    const built = await build('/repo/apps/demo', {
      mode: 'production',
      log: () => {},
      fileSystem: fs,
      resolver,
      engine,
      frameworkDir: '/repo/packages/core',
      evaluate,
    });

    const cardDesc = JSON.parse(built.fs.get('public/@acme/demo@1.2.3/card/card.component.json') as string);
    expect(cardDesc.settings).toEqual({ type: 'object', properties: { heading: { type: 'string' } } });
    expect(cardDesc.telemetryEvents).toEqual([{ name: 'card.clicked', fields: { id: { type: 'string' } } }]);

    const bannerDesc = JSON.parse(built.fs.get('public/@acme/demo@1.2.3/banner/banner.component.json') as string);
    expect(bannerDesc.settings).toEqual({ type: 'object', properties: { tone: { type: 'string' } } });
    expect(bannerDesc.telemetryEvents).toEqual([{ name: 'banner.shown', fields: { slot: { type: 'string' } } }]);

    const distDesc = JSON.parse(built.fs.get('public/@acme/demo@1.2.3/distribution.json') as string);
    expect(distDesc.paletteTelemetryEvents).toEqual([{ name: 'demo.loaded', fields: { ok: { type: 'boolean' } } }]);
  });

  it('runs full build -> checkPaletteBuild -> planRelease -> release (upload, idempotent no-op, conflict, css dep conflict)', async () => {
    const fs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/demo:',
        '    dependencies:',
        '      react:',
        '        specifier: 19.2.0',
        '        version: 19.2.0',
        '      "@mosetta/react":',
        '        specifier: 0.0.1',
        '        version: 0.0.1',
        '      tiny-css-lib:',
        '        specifier: 1.2.0',
        '        version: 1.2.0',
        '      tiny-util:',
        '        specifier: 1.0.0',
        '        version: 1.0.0',
        '  packages/build:',
        '    dependencies:',
        '      "@mosetta/runtime":',
        '        specifier: 0.0.1',
        '        version: 0.0.1',
        '      "@mosetta/react":',
        '        specifier: 0.0.1',
        '        version: 0.0.1',
      ].join('\n'),
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/package.json': JSON.stringify({
        name: 'react',
        version: '19.2.0',
        exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js' },
      }),
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/index.js': 'export const version = "19.2.0";',
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/jsx-runtime.js': 'export function jsx(type, props) { return { type, props }; }\nexport const jsxs = jsx;\nexport const Fragment = Symbol.for("react.fragment");',
      '/repo/node_modules/.pnpm/@mosetta+runtime@0.0.1/node_modules/@mosetta/runtime/package.json': JSON.stringify({
        name: '@mosetta/runtime',
        version: '0.0.1',
        exports: { '.': './src/index.js', './bootstrap': './src/bootstrap.js' },
      }),
      '/repo/node_modules/.pnpm/@mosetta+runtime@0.0.1/node_modules/@mosetta/runtime/src/index.js': 'export const __asset = (rel) => rel;',
      '/repo/node_modules/.pnpm/@mosetta+runtime@0.0.1/node_modules/@mosetta/runtime/src/bootstrap.js': 'export function bootPageLoader() { return { base: "https://example.invalid/" }; }',
      '/repo/node_modules/.pnpm/@mosetta+react@0.0.1/node_modules/@mosetta/react/package.json': JSON.stringify({
        name: '@mosetta/react',
        version: '0.0.1',
        exports: { '.': './src/index.js', './ssr': './src/ssr.js' },
      }),
      '/repo/node_modules/.pnpm/@mosetta+react@0.0.1/node_modules/@mosetta/react/src/index.js': 'export const reactBridge = true;',
      '/repo/node_modules/.pnpm/@mosetta+react@0.0.1/node_modules/@mosetta/react/src/ssr.js': 'export function defineSsrSide() { return { render: () => "<div/>" }; }',
      '/repo/node_modules/.pnpm/tiny-css-lib@1.2.0/node_modules/tiny-css-lib/package.json': JSON.stringify({
        name: 'tiny-css-lib',
        version: '1.2.0',
        exports: { './styles.css': './styles.css' },
      }),
      '/repo/node_modules/.pnpm/tiny-css-lib@1.2.0/node_modules/tiny-css-lib/styles.css': '@font-face { font-family: Tiny; src: url(./font.woff2); }',
      '/repo/node_modules/.pnpm/tiny-css-lib@1.2.0/node_modules/tiny-css-lib/font.woff2': 'WOFF2-FONT-BYTES',
      '/repo/node_modules/.pnpm/tiny-util@1.0.0/node_modules/tiny-util/package.json': JSON.stringify({
        name: 'tiny-util',
        version: '1.0.0',
        exports: { '.': './index.js' },
      }),
      '/repo/node_modules/.pnpm/tiny-util@1.0.0/node_modules/tiny-util/index.js': 'export const helper = (v) => String(v);',
      '/repo/apps/demo/package.json': JSON.stringify({
        name: '@acme/demo',
        version: '1.0.0',
        dependencies: {
          react: '19.2.0',
          '@mosetta/react': '0.0.1',
          'tiny-css-lib': '1.2.0',
          'tiny-util': '1.0.0',
        },
        exports: {
          './card': './tiles/card/card.component.tsx',
          './forms/button': {
            'mosetta:component': './tiles/forms/button/index.component.tsx',
            'mosetta:script': './tiles/forms/button/index.script.tsx',
            'mosetta:editor': './tiles/forms/button/index.editor.tsx',
            'mosetta:server': './tiles/forms/button/index.server.ts',
            'mosetta:styles': './tiles/forms/button/index.styles.css',
          },
        },
        mosetta: {
          title: 'Demo',
          description: 'Demo palette',
          icon: './assets/palette-icon.svg',
          cover: './assets/palette-cover.png',
        },
      }),
      '/repo/apps/demo/assets/palette-icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>',
      '/repo/apps/demo/assets/palette-cover.png': 'PNG-COVER-DATA',
      '/repo/apps/demo/tiles/card/card.component.tsx': [
        'import \'tiny-css-lib/styles.css\';',
        'import { helper } from \'tiny-util\';',
        'import logoUrl from \'./card-logo.png\';',
        '/** @doc Card\nCard docs. */',
        'export default function Card() { return <div>{helper(logoUrl)}</div>; }',
      ].join('\n'),
      '/repo/apps/demo/tiles/card/card.styles.css': '.card { background: url(./card-bg.svg); }',
      '/repo/apps/demo/tiles/card/card-bg.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"/>',
      '/repo/apps/demo/tiles/card/card.icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 6 6"/>',
      '/repo/apps/demo/tiles/card/card-logo.png': 'PNG-LOGO-DATA',
      '/repo/apps/demo/tiles/forms/button/index.component.tsx': 'export default function Button() { return <button>Ok</button>; }',
      '/repo/apps/demo/tiles/forms/button/index.script.tsx': 'export default function mount() { return true; }',
      '/repo/apps/demo/tiles/forms/button/index.editor.tsx': 'export default function Editor() { return <span>Ed</span>; }',
      '/repo/apps/demo/tiles/forms/button/index.server.ts': 'export default { fetch: async () => new Response(JSON.stringify({ actions: [], handlers: [] }), { headers: { "content-type": "application/json" } }) };',
      '/repo/apps/demo/tiles/forms/button/index.styles.css': '.btn { color: #00f; }',
    });

    const catalog = {
      ...scanCatalog({
        fileSystem: fs,
        root: '/repo/apps/demo',
        frameworkDir: '/repo/packages/build',
        includeDev: false,
      }),
      framework: {
        '@mosetta/runtime': '/repo/node_modules/.pnpm/@mosetta+runtime@0.0.1/node_modules/@mosetta/runtime/src/index.js',
        '@mosetta/runtime/bootstrap': '/repo/node_modules/.pnpm/@mosetta+runtime@0.0.1/node_modules/@mosetta/runtime/src/bootstrap.js',
      },
    };
    const resolver = new PackagesResolver({ fileSystem: fs, catalog });
    const engine = await createEsbuildEngine();

    const built = await build('/repo/apps/demo', {
      mode: 'production',
      log: () => {},
      fileSystem: fs,
      resolver,
      engine,
      frameworkDir: '/repo/packages/build',
    });
    const releaseInput = toReleaseInput(built);
    expect(() => checkPaletteBuild(releaseInput.catalogs, '@acme/demo')).not.toThrow();

    const stores = { public: createMemStore(), private: createMemStore() };
    const plan1 = await planRelease(stores, releaseInput);
    expect(plan1.conflicts).toEqual([]);
    expect(plan1.fresh).toEqual(expect.arrayContaining([
      '@acme/demo@1.0.0',
      'tiny-css-lib/styles.css@1.2.0',
      'tiny-util@1.0.0',
      'react/jsx-runtime@19.2.0',
    ]));

    const first = await release(stores, releaseInput);
    if ('dryRun' in first) throw new Error('expected non-dryRun release result');
    const firstUploaded = first.uploaded as { public: number; private: number; prefabs: number };
    expect(first.attempts).toBe(1);
    expect(firstUploaded.public).toBeGreaterThan(0);
    expect(firstUploaded.private).toBeGreaterThan(0);

    const pubKeys = [...stores.public.objects.keys()];
    const privKeys = [...stores.private.objects.keys()];
    expect(pubKeys).toEqual(expect.arrayContaining([
      '@acme/demo@1.0.0/distribution.json',
      '@acme/demo@1.0.0/doc.md',
      '@acme/demo@1.0.0/card/card.component.js',
      '@acme/demo@1.0.0/card/card.component.json',
      '@acme/demo@1.0.0/card/card.styles.css',
      '@acme/demo@1.0.0/card/doc.md',
      '@acme/demo@1.0.0/forms/button/button.component.js',
      '@acme/demo@1.0.0/forms/button/button.script.js',
      '@acme/demo@1.0.0/forms/button/loader.js',
      '@acme/demo@1.0.0/forms/button/button.editor.js',
      '@acme/demo@1.0.0/forms/button/button.editor.css',
      'deps/tiny-css-lib@1.2.0/styles.css',
      'deps/tiny-css-lib@1.2.0/styles.css.json',
      'deps/tiny-util@1.0.0/tiny-util@1.0.0.js',
      'deps/react@19.2.0/jsx-runtime.js',
    ]));
    expect(pubKeys.some((k) => /^@acme\/demo@1\.0\.0\/icon\.[0-9a-f]+\.svg$/.test(k))).toBe(true);
    expect(pubKeys.some((k) => /^@acme\/demo@1\.0\.0\/cover\.[0-9a-f]+\.png$/.test(k))).toBe(true);
    expect(pubKeys.some((k) => /^@acme\/demo@1\.0\.0\/card\/card-logo_[0-9a-f]+\.png$/.test(k))).toBe(true);
    expect(pubKeys.some((k) => /^@acme\/demo@1\.0\.0\/card\/card-bg_[0-9a-f]+\.svg$/.test(k))).toBe(true);
    expect(pubKeys.some((k) => /^@acme\/demo@1\.0\.0\/card\/component\.icon\.[0-9a-f]+\.svg$/.test(k))).toBe(true);
    expect(pubKeys.some((k) => /^deps\/tiny-css-lib@1\.2\.0\/font_[0-9a-f]+\.woff2$/.test(k))).toBe(true);
    expect(privKeys).toEqual(expect.arrayContaining([
      '@acme/demo@1.0.0/card/card.component.js.map',
      '@acme/demo@1.0.0/forms/button/button.server.mjs',
      '@acme/demo@1.0.0/forms/button/button.server.mjs.map',
      '@acme/demo@1.0.0/forms/button/button.server.json',
      '@acme/demo@1.0.0/forms/button/button.ssr.mjs',
      '@acme/demo@1.0.0/forms/button/button.ssr.mjs.map',
      '@acme/demo@1.0.0/forms/button/button.ssr.json',
    ]));

    // 2nd release with identical bytes is an idempotent no-op (only modules.json rewritten)
    const second = await release(stores, releaseInput);
    if ('dryRun' in second) throw new Error('expected non-dryRun release result');
    expect(second.fresh).toEqual([]);
    expect(second.uploaded).toEqual({ public: 0, private: 0, prefabs: 0 });
    expect(second.same).toBe(releaseInput.catalogs.public.length + releaseInput.catalogs.private.length);

    // Conflict probe: modified component under same version 1.0.0 is refused with actionable message
    const modifiedJs = new TextEncoder().encode('/* modified component bytes */');
    const modifiedCardInput = {
      ...releaseInput,
      catalogs: {
        ...releaseInput.catalogs,
        public: releaseInput.catalogs.public.map((e: { id: string; integrity?: string }) => (
          e.id === '@acme/demo@1.0.0/card/component' ? { ...e, integrity: 'sha256-changed' } : e
        )),
      },
      read: async (side: string, key: string) => (
        side === 'public' && key === '@acme/demo@1.0.0/card/card.component.js'
          ? modifiedJs
          : releaseInput.read(side, key)
      ),
    };
    let refused: unknown;
    try {
      await release(stores, modifiedCardInput);
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(ReleaseRefused);
    expect((refused as Error).message).toContain('@acme/demo@1.0.0: mosetta version patch --package @acme/demo');

    // CSS dep conflict formats cleanly (no `undefined@version`)
    const cssConflictPlan = releasePlan(
      [{ id: 'deps/tiny-css-lib@1.2.0/styles.css', reference: { type: 'css', specifier: 'tiny-css-lib/styles.css', version: '1.2.0' }, integrity: 'sha256-old' }],
      [{ id: 'deps/tiny-css-lib@1.2.0/styles.css', reference: { type: 'css', specifier: 'tiny-css-lib/styles.css', version: '1.2.0' }, integrity: 'sha256-new' }],
    );
    expect(cssConflictPlan.conflicts).toEqual([
      { id: 'deps/tiny-css-lib@1.2.0/styles.css', release: 'package tiny-css-lib/styles.css@1.2.0' },
    ]);
  });

  it('keeps diamond excludeLibraries discovery order-invariant, cycle-safe, and promotes isDev correctly', () => {
    const makeDiamondFs = (appDeps: Record<string, string>, excludeFirst = false) => makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/app-a:',
        '    dependencies:',
        ...Object.keys(appDeps).flatMap((k) => [
          `      ${k}:`,
          '        specifier: workspace:*',
          `        version: link:../../packages/${k}`,
        ]),
        '  packages/kit-b:',
        '    dependencies:',
        '      kit-x:',
        '        specifier: workspace:*',
        '        version: link:../kit-x',
        '  packages/kit-a2:',
        '    dependencies:',
        '      kit-x:',
        '        specifier: workspace:*',
        '        version: link:../kit-x',
        '  packages/kit-x:',
        '    dependencies:',
        '      kit-d:',
        '        specifier: workspace:*',
        '        version: link:../kit-d',
      ].join('\n'),
      '/repo/apps/app-a/package.json': JSON.stringify({
        name: 'app-a',
        version: '1.0.0',
        dependencies: appDeps,
        mosetta: { title: 'App A' },
      }),
      '/repo/packages/kit-b/package.json': JSON.stringify({
        name: 'kit-b',
        version: '1.0.0',
        dependencies: { 'kit-x': 'workspace:*' },
        mosetta: { title: 'Kit B', excludeLibraries: excludeFirst ? [] : ['kit-d'] },
      }),
      '/repo/packages/kit-a2/package.json': JSON.stringify({
        name: 'kit-a2',
        version: '1.0.0',
        dependencies: { 'kit-x': 'workspace:*' },
        mosetta: { title: 'Kit A2', excludeLibraries: excludeFirst ? ['kit-d'] : [] },
      }),
      '/repo/packages/kit-x/package.json': JSON.stringify({
        name: 'kit-x',
        version: '1.0.0',
        dependencies: { 'kit-d': 'workspace:*' },
        mosetta: { title: 'Kit X' },
      }),
      '/repo/packages/kit-d/package.json': JSON.stringify({
        name: 'kit-d',
        version: '1.0.0',
        mosetta: { title: 'Kit D' },
      }),
    });

    const bFirstFs = makeDiamondFs({ 'kit-b': 'workspace:*', 'kit-a2': 'workspace:*' });
    const a2FirstFs = makeDiamondFs({ 'kit-a2': 'workspace:*', 'kit-b': 'workspace:*' });

    const bCat = scanCatalog({ fileSystem: bFirstFs, root: '/repo/apps/app-a', frameworkDir: '/repo/packages/core', includeDev: false });
    const a2Cat = scanCatalog({ fileSystem: a2FirstFs, root: '/repo/apps/app-a', frameworkDir: '/repo/packages/core', includeDev: false });
    expect(bCat.edges['/repo/packages/kit-x']?.['kit-d']).toBe('/repo/packages/kit-d');
    expect(a2Cat.edges['/repo/packages/kit-x']?.['kit-d']).toBe('/repo/packages/kit-d');

    const bRoots = discoverRoots(bFirstFs, '/repo/apps/app-a', {
      resolver: new PackagesResolver({ fileSystem: bFirstFs, catalog: bCat }),
      includeDev: false,
    }).map((r: { namespace: string }) => r.namespace);
    const a2Roots = discoverRoots(a2FirstFs, '/repo/apps/app-a', {
      resolver: new PackagesResolver({ fileSystem: a2FirstFs, catalog: a2Cat }),
      includeDev: false,
    }).map((r: { namespace: string }) => r.namespace);
    // Compare the actual traversal. Sorting the result would hide which alias wins on first use.
    expect(bRoots).toEqual(['app-a', 'kit-a2', 'kit-x', 'kit-d', 'kit-b']);
    expect(a2Roots).toEqual(bRoots);

    // Visit a restrictive path first as well. The second path must still add kit-d.
    const restricted = makeDiamondFs({ 'kit-a2': 'workspace:*', 'kit-b': 'workspace:*' }, true);
    const catalog = scanCatalog({ fileSystem: restricted, root: '/repo/apps/app-a', frameworkDir: '/repo/packages/core', includeDev: false });
    expect(discoverRoots(restricted, '/repo/apps/app-a', {
      resolver: new PackagesResolver({ fileSystem: restricted, catalog }),
      includeDev: false,
    }).map((r: { namespace: string }) => r.namespace)).toEqual(['app-a', 'kit-a2', 'kit-x', 'kit-b', 'kit-d']);

    // Cycle safety with excludeLibraries
    const cycleFs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/app-a:',
        '    dependencies:',
        '      kit-a:',
        '        specifier: workspace:*',
        '        version: link:../../packages/kit-a',
        '  packages/kit-a:',
        '    dependencies:',
        '      kit-b:',
        '        specifier: workspace:*',
        '        version: link:../kit-b',
        '  packages/kit-b:',
        '    dependencies:',
        '      kit-a:',
        '        specifier: workspace:*',
        '        version: link:../kit-a',
        '      kit-x:',
        '        specifier: workspace:*',
        '        version: link:../kit-x',
      ].join('\n'),
      '/repo/apps/app-a/package.json': JSON.stringify({
        name: 'app-a',
        version: '1.0.0',
        dependencies: { 'kit-a': 'workspace:*' },
        mosetta: { title: 'App A' },
      }),
      '/repo/packages/kit-a/package.json': JSON.stringify({
        name: 'kit-a',
        version: '1.0.0',
        dependencies: { 'kit-b': 'workspace:*' },
        mosetta: { title: 'Kit A', excludeLibraries: ['kit-x'] },
      }),
      '/repo/packages/kit-b/package.json': JSON.stringify({
        name: 'kit-b',
        version: '1.0.0',
        dependencies: { 'kit-a': 'workspace:*', 'kit-x': 'workspace:*' },
        mosetta: { title: 'Kit B' },
      }),
      '/repo/packages/kit-x/package.json': JSON.stringify({
        name: 'kit-x',
        version: '1.0.0',
        mosetta: { title: 'Kit X' },
      }),
    });
    const cycleCat = scanCatalog({ fileSystem: cycleFs, root: '/repo/apps/app-a', frameworkDir: '/repo/packages/core', includeDev: false });
    const cycleRoots = discoverRoots(cycleFs, '/repo/apps/app-a', {
      resolver: new PackagesResolver({ fileSystem: cycleFs, catalog: cycleCat }),
      includeDev: false,
    });
    expect(cycleRoots.map((r: { namespace: string }) => r.namespace)).toEqual(['app-a', 'kit-a', 'kit-b']);

    // Diamond isDev promotion: kit-b (prod, excludes kit-d) -> kit-x -> kit-d, plus kit-dev (dev) -> kit-x -> kit-d
    const promoFs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/app-a:',
        '    dependencies:',
        '      kit-b:',
        '        specifier: workspace:*',
        '        version: link:../../packages/kit-b',
        '    devDependencies:',
        '      kit-dev:',
        '        specifier: workspace:*',
        '        version: link:../../packages/kit-dev',
        '  packages/kit-b:',
        '    dependencies:',
        '      kit-x:',
        '        specifier: workspace:*',
        '        version: link:../kit-x',
        '  packages/kit-dev:',
        '    dependencies:',
        '      kit-x:',
        '        specifier: workspace:*',
        '        version: link:../kit-x',
        '  packages/kit-x:',
        '    dependencies:',
        '      kit-d:',
        '        specifier: workspace:*',
        '        version: link:../kit-d',
      ].join('\n'),
      '/repo/apps/app-a/package.json': JSON.stringify({
        name: 'app-a',
        version: '1.0.0',
        dependencies: { 'kit-b': 'workspace:*' },
        devDependencies: { 'kit-dev': 'workspace:*' },
        mosetta: { title: 'App A' },
      }),
      '/repo/packages/kit-b/package.json': JSON.stringify({
        name: 'kit-b',
        version: '1.0.0',
        dependencies: { 'kit-x': 'workspace:*' },
        mosetta: { title: 'Kit B', excludeLibraries: ['kit-d'] },
      }),
      '/repo/packages/kit-dev/package.json': JSON.stringify({
        name: 'kit-dev',
        version: '1.0.0',
        dependencies: { 'kit-x': 'workspace:*' },
        mosetta: { title: 'Kit Dev' },
      }),
      '/repo/packages/kit-x/package.json': JSON.stringify({
        name: 'kit-x',
        version: '1.0.0',
        dependencies: { 'kit-d': 'workspace:*' },
        mosetta: { title: 'Kit X' },
      }),
      '/repo/packages/kit-d/package.json': JSON.stringify({
        name: 'kit-d',
        version: '1.0.0',
        mosetta: { title: 'Kit D' },
      }),
    });
    const promoCat = scanCatalog({ fileSystem: promoFs, root: '/repo/apps/app-a', frameworkDir: '/repo/packages/core', includeDev: true });
    const promoRoots = discoverRoots(promoFs, '/repo/apps/app-a', {
      resolver: new PackagesResolver({ fileSystem: promoFs, catalog: promoCat }),
      includeDev: true,
    });
    const byName = new Map(promoRoots.map((r: { namespace: string; isDev: boolean }) => [r.namespace, r.isDev]));
    expect(byName.get('kit-x')).toBe(false);
    expect(byName.get('kit-d')).toBe(true);
  });

  it('auto-seeds react/jsx-runtime for standalone .tsx palettes using jsx: automatic without explicit react import', async () => {
    const fs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/jsx-only:',
        '    dependencies:',
        '      react:',
        '        specifier: 19.2.0',
        '        version: 19.2.0',
      ].join('\n'),
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/package.json': JSON.stringify({
        name: 'react',
        version: '19.2.0',
        exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js' },
      }),
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/index.js': 'export const version = "19.2.0";',
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/jsx-runtime.js': 'export function jsx(type, props) { return { type, props }; }\nexport const jsxs = jsx;\nexport const Fragment = Symbol.for("react.fragment");',
      '/repo/apps/jsx-only/package.json': JSON.stringify({
        name: '@acme/jsx-only',
        version: '1.0.0',
        dependencies: { react: '19.2.0' },
        exports: {
          './card': './tiles/card/card.component.tsx',
          './badge': './tiles/badge/badge.component.jsx',
        },
        mosetta: { title: 'JSX Only' },
      }),
      '/repo/apps/jsx-only/tiles/card/card.component.tsx': 'export default function Card() { return <div>Hello</div>; }',
      '/repo/apps/jsx-only/tiles/badge/badge.component.jsx': 'export default function Badge() { return <span>New</span>; }',
    });

    const catalog = scanCatalog({
      fileSystem: fs,
      root: '/repo/apps/jsx-only',
      frameworkDir: '/repo/packages/build',
      includeDev: false,
    });
    expect(catalog.edges['/repo/apps/jsx-only']?.react).toContain('react');

    const resolver = new PackagesResolver({ fileSystem: fs, catalog });
    const engine = await createEsbuildEngine();
    const built = await build('/repo/apps/jsx-only', {
      mode: 'production',
      log: () => {},
      fileSystem: fs,
      resolver,
      engine,
      frameworkDir: '/repo/packages/build',
    });

    expect(built.fs.get('public/deps/react@19.2.0/jsx-runtime.js')).toBeDefined();
    const cardDesc = JSON.parse(built.fs.get('public/@acme/jsx-only@1.0.0/card/card.component.json') as string);
    expect(cardDesc.dependencies).toEqual(['deps/react@19.2.0/jsx-runtime']);
    const badgeDesc = JSON.parse(built.fs.get('public/@acme/jsx-only@1.0.0/badge/badge.component.json') as string);
    expect(badgeDesc.dependencies).toEqual(['deps/react@19.2.0/jsx-runtime']);
  });

  it('builds and releases .mjs dependency subpaths without colliding with JSON descriptors or .js subpaths', async () => {
    const fs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/mjs-app:',
        '    dependencies:',
        '      mjs-lib:',
        '        specifier: 1.0.0',
        '        version: 1.0.0',
      ].join('\n'),
      '/repo/node_modules/.pnpm/mjs-lib@1.0.0/node_modules/mjs-lib/package.json': JSON.stringify({
        name: 'mjs-lib',
        version: '1.0.0',
        exports: {
          './sub.mjs': './sub.mjs',
          './sub.js': './sub.js',
        },
      }),
      '/repo/node_modules/.pnpm/mjs-lib@1.0.0/node_modules/mjs-lib/sub.mjs': 'export const kind = "mjs";',
      '/repo/node_modules/.pnpm/mjs-lib@1.0.0/node_modules/mjs-lib/sub.js': 'export const kind = "js";',
      '/repo/apps/mjs-app/package.json': JSON.stringify({
        name: '@acme/mjs-app',
        version: '1.0.0',
        dependencies: { 'mjs-lib': '1.0.0' },
        exports: { './card': './tiles/card/card.component.ts' },
        mosetta: { title: 'MJS App' },
      }),
      '/repo/apps/mjs-app/tiles/card/card.component.ts': [
        'import { kind as mjsKind } from \'mjs-lib/sub.mjs\';',
        'import { kind as jsKind } from \'mjs-lib/sub.js\';',
        'export default function Card() { return [mjsKind, jsKind].join(\':\'); }',
      ].join('\n'),
    });

    const catalog = scanCatalog({
      fileSystem: fs,
      root: '/repo/apps/mjs-app',
      frameworkDir: '/repo/packages/build',
      includeDev: false,
    });
    const resolver = new PackagesResolver({ fileSystem: fs, catalog });
    const engine = await createEsbuildEngine();
    const built = await build('/repo/apps/mjs-app', {
      mode: 'production',
      log: () => {},
      fileSystem: fs,
      resolver,
      engine,
      frameworkDir: '/repo/packages/build',
    });

    const mjsBundle = built.fs.get('public/deps/mjs-lib@1.0.0/sub.mjs') as string;
    const mjsDescRaw = built.fs.get('public/deps/mjs-lib@1.0.0/sub.mjs.json') as string;
    const mjsMap = built.fs.get('private/deps/mjs-lib@1.0.0/sub.mjs.map') as string;
    const jsBundle = built.fs.get('public/deps/mjs-lib@1.0.0/sub.js') as string;
    const jsDescRaw = built.fs.get('public/deps/mjs-lib@1.0.0/sub.json') as string;

    expect(mjsBundle).toContain('__mosetta__');
    expect(mjsBundle).not.toContain('"reference"');
    expect(JSON.parse(mjsDescRaw)).toMatchObject({
      id: 'deps/mjs-lib@1.0.0/sub.mjs',
      reference: { type: 'package', specifier: 'mjs-lib/sub.mjs', version: '1.0.0' },
    });
    expect(JSON.parse(mjsMap)).toMatchObject({ version: 3 });
    expect(jsBundle).toContain('__mosetta__');
    expect(JSON.parse(jsDescRaw)).toMatchObject({
      id: 'deps/mjs-lib@1.0.0/sub.js',
      reference: { type: 'package', specifier: 'mjs-lib/sub.js', version: '1.0.0' },
    });

    const stores = { public: createMemStore(), private: createMemStore() };
    const releaseInput = toReleaseInput(built);
    const res1 = await release(stores, releaseInput);
    expect(res1.fresh).toEqual(expect.arrayContaining([
      '@acme/mjs-app@1.0.0',
      'mjs-lib/sub.mjs@1.0.0',
      'mjs-lib/sub.js@1.0.0',
    ]));
    expect(stores.public.objects.has('deps/mjs-lib@1.0.0/sub.mjs')).toBe(true);
    expect(stores.public.objects.has('deps/mjs-lib@1.0.0/sub.mjs.json')).toBe(true);
    expect(stores.private.objects.has('deps/mjs-lib@1.0.0/sub.mjs.map')).toBe(true);
    expect(stores.public.objects.has('deps/mjs-lib@1.0.0/sub.js')).toBe(true);
    expect(stores.public.objects.has('deps/mjs-lib@1.0.0/sub.json')).toBe(true);

    const res2 = await release(stores, releaseInput);
    if ('dryRun' in res2) throw new Error('expected non-dryRun release result');
    expect(res2.fresh).toEqual([]);
    expect(res2.uploaded).toEqual({ public: 0, private: 0, prefabs: 0 });
  });

  it('keeps already-deployed published .js and /index.js subpath dependencies without uploading or refusing', async () => {
    const fs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/kept-app:',
        '    dependencies:',
        '      mjs-lib:',
        '        specifier: 1.0.0',
        '        version: 1.0.0',
        '      pkg:',
        '        specifier: 1.0.0',
        '        version: 1.0.0',
      ].join('\n'),
      '/repo/node_modules/.pnpm/mjs-lib@1.0.0/node_modules/mjs-lib/package.json': JSON.stringify({
        name: 'mjs-lib',
        version: '1.0.0',
        exports: { './sub.js': './sub.js' },
      }),
      '/repo/node_modules/.pnpm/mjs-lib@1.0.0/node_modules/mjs-lib/sub.js': 'export const subVal = "new-sub";',
      '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/package.json': JSON.stringify({
        name: 'pkg',
        version: '1.0.0',
        exports: { './index.js': './index.js' },
      }),
      '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.js': 'export const idxVal = "new-index";',
      '/repo/apps/kept-app/package.json': JSON.stringify({
        name: '@acme/kept-app',
        version: '1.0.0',
        dependencies: { 'mjs-lib': '1.0.0', pkg: '1.0.0' },
        exports: { './card': './tiles/card/card.component.ts' },
        mosetta: { title: 'Kept App' },
      }),
      '/repo/apps/kept-app/tiles/card/card.component.ts': [
        'import { subVal } from \'mjs-lib/sub.js\';',
        'import { idxVal } from \'pkg/index.js\';',
        'export default function Card() { return [subVal, idxVal].join(\':\'); }',
      ].join('\n'),
    });

    const catalog = scanCatalog({
      fileSystem: fs,
      root: '/repo/apps/kept-app',
      frameworkDir: '/repo/packages/build',
      includeDev: false,
    });
    const resolver = new PackagesResolver({ fileSystem: fs, catalog });
    const engine = await createEsbuildEngine();
    const built = await build('/repo/apps/kept-app', {
      mode: 'production',
      log: () => {},
      fileSystem: fs,
      resolver,
      engine,
      frameworkDir: '/repo/packages/build',
    });

    const preSeededCatalog = [
      {
        id: 'deps/mjs-lib@1.0.0/sub.js',
        reference: { type: 'package', specifier: 'mjs-lib/sub.js', version: '1.0.0' },
        assets: [],
        dependencies: [],
        integrity: 'sha256-previously-deployed-sub',
      },
      {
        id: 'deps/pkg@1.0.0/index.js',
        reference: { type: 'package', specifier: 'pkg/index.js', version: '1.0.0' },
        assets: [],
        dependencies: [],
        integrity: 'sha256-previously-deployed-index',
      },
    ];
    const stores = {
      public: createMemStore({
        'index.json': { body: JSON.stringify({ version: 1, palettes: {} }) },
        'deps/index.json': {
          body: JSON.stringify({ version: 1, entries: Object.fromEntries(preSeededCatalog.map((e) => [e.id, e])) }),
        },
        'deps/mjs-lib@1.0.0/sub.js': { body: '/* old sub.js */' },
        'deps/mjs-lib@1.0.0/sub.json': { body: JSON.stringify(preSeededCatalog[0]) },
        'deps/pkg@1.0.0/index.js': { body: '/* old index.js */' },
        'deps/pkg@1.0.0/index.json': { body: JSON.stringify(preSeededCatalog[1]) },
      }),
      private: createMemStore({
        'index.json': { body: JSON.stringify({ version: 1, palettes: {} }) },
        'deps/mjs-lib@1.0.0/sub.js.map': { body: '{"version":3}' },
        'deps/pkg@1.0.0/index.js.map': { body: '{"version":3}' },
      }),
    };

    const releaseInput = toReleaseInput(built);
    const plan = await planRelease(stores, releaseInput);
    expect(plan.kept).toBe(2);
    expect(plan.conflicts).toEqual([]);
    expect(plan.fresh).toEqual(['@acme/kept-app@1.0.0']);
    expect(plan.need.public).not.toContain('deps/mjs-lib@1.0.0/sub.js');
    expect(plan.need.public).not.toContain('deps/mjs-lib@1.0.0/sub.json');
    expect(plan.need.public).not.toContain('deps/pkg@1.0.0/index.js');
    expect(plan.need.public).not.toContain('deps/pkg@1.0.0/index.json');
    expect(plan.need.private).not.toContain('deps/mjs-lib@1.0.0/sub.js.map');
    expect(plan.need.private).not.toContain('deps/pkg@1.0.0/index.js.map');

    const res = await release(stores, releaseInput);
    expect(res.kept).toBe(2);
    expect(res.fresh).toEqual(['@acme/kept-app@1.0.0']);
    expect(new TextDecoder().decode(stores.public.objects.get('deps/mjs-lib@1.0.0/sub.js')?.body)).toBe('/* old sub.js */');
    expect(new TextDecoder().decode(stores.public.objects.get('deps/pkg@1.0.0/index.js')?.body)).toBe('/* old index.js */');

    const res2 = await release(stores, releaseInput);
    if ('dryRun' in res2) throw new Error('expected non-dryRun release result');
    expect(res2.kept).toBe(2);
    expect(res2.fresh).toEqual([]);
    expect(res2.uploaded).toEqual({ public: 0, private: 0, prefabs: 0 });
  });

  it('keeps the published import graph when an alias points to the same file', () => {
    const stored = {
      id: 'deps/pkg@1.0.0/sub',
      reference: { type: 'package', specifier: 'pkg/sub', version: '1.0.0' },
      integrity: 'sha256-old',
      dependencies: ['deps/old@1.0.0'],
      lazyDependencies: ['deps/lazy@1.0.0'],
      assets: ['old.png'],
    };
    const alias = {
      id: stored.id + '.js',
      reference: { ...stored.reference, specifier: 'pkg/sub.js' },
    };
    for (const integrity of [stored.integrity, 'sha256-new']) {
      const plan = releasePlan([stored], [{ ...alias, integrity, dependencies: ['deps/new@1.0.0'] }]);
      expect(plan.catalog).toEqual([stored, { ...stored, ...alias }]);
      expect(plan.fresh.size).toBe(0);
      expect(plan.conflicts).toEqual([]);
    }
  });

  it('treats cross-release published dependency aliases sharing artifactKeyOf as kept (both directions) without ReleaseRefused', async () => {
    const engine = await createEsbuildEngine();

    const buildApp = async (appName: string, imports: string[], exportsMap: Record<string, string>) => {
      const fs = makeMemFs({
        '/repo/pnpm-lock.yaml': [
          'lockfileVersion: \'9.0\'',
          'importers:',
          `  apps/${appName}:`,
          '    dependencies:',
          '      pkg:',
          '        specifier: 1.0.0',
          '        version: 1.0.0',
        ].join('\n'),
        '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/package.json': JSON.stringify({
          name: 'pkg',
          version: '1.0.0',
          exports: exportsMap,
        }),
        '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.js': `export const rootVal = "${appName}-root";`,
        '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/sub.js': `export const subVal = "${appName}-sub";`,
        [`/repo/apps/${appName}/package.json`]: JSON.stringify({
          name: `@acme/${appName}`,
          version: '1.0.0',
          dependencies: { pkg: '1.0.0' },
          exports: { './card': './tiles/card/card.component.ts' },
          mosetta: { title: appName },
        }),
        [`/repo/apps/${appName}/tiles/card/card.component.ts`]: [
          ...imports,
          'export default function Card() { return "ok"; }',
        ].join('\n'),
      });
      const catalog = scanCatalog({
        fileSystem: fs,
        root: `/repo/apps/${appName}`,
        frameworkDir: '/repo/packages/build',
        includeDev: false,
      });
      const resolver = new PackagesResolver({ fileSystem: fs, catalog });
      return build(`/repo/apps/${appName}`, {
        mode: 'production',
        log: () => {},
        fileSystem: fs,
        resolver,
        engine,
        frameworkDir: '/repo/packages/build',
      });
    };

    async function checkKeptManifest(store: ReturnType<typeof createMemStore>, app: string, suffix: string) {
      const manifest = await store.get(`@acme/${app}@1.0.0/manifest.json`).then((response) => response.json());
      const index = await store.get('deps/index.json').then((response) => response.json());
      for (const name of ['index', 'sub']) {
        const base = `deps/pkg@1.0.0/${name}`;
        const stored = store.objects.get(`${base}.js`);
        if (!stored) throw new Error(`missing ${base}.js`);
        const expected = { id: base + suffix, integrity: await sriOf(stored.body) };
        expect(manifest.entities).toContainEqual(expect.objectContaining(expected));
        expect(index.entries[expected.id]).toMatchObject(expected);
      }
    }

    // Direction 1: App A deploys deps/pkg@1.0.0/index and deps/pkg@1.0.0/sub;
    // App B builds pkg/index.js (deps/pkg@1.0.0/index.js) and pkg/sub.js (deps/pkg@1.0.0/sub.js).
    const exportsBoth = {
      '.': './index.js',
      './index': './index.js',
      './index.js': './index.js',
      './sub': './sub.js',
      './sub.js': './sub.js',
    };
    const appA1 = await buildApp('app-a1', ['import { rootVal } from \'pkg/index\';', 'import { subVal } from \'pkg/sub\';', 'void rootVal; void subVal;'], exportsBoth);
    const importsWithExtension = ['import { rootVal } from \'pkg/index.js\';', 'import { subVal } from \'pkg/sub.js\';', 'void rootVal; void subVal;'];
    const appB1 = await buildApp('app-b1', importsWithExtension, exportsBoth);

    const stores1 = { public: createMemStore(), private: createMemStore() };
    await release(stores1, toReleaseInput(appA1));
    const initialDeps = await (await stores1.public.get('deps/index.json')).text();
    const originalIndexBytes = new TextDecoder().decode(stores1.public.objects.get('deps/pkg@1.0.0/index.js')?.body);
    const originalSubBytes = new TextDecoder().decode(stores1.public.objects.get('deps/pkg@1.0.0/sub.js')?.body);

    const b1Input = toReleaseInput(appB1);
    const planB1 = await planRelease(stores1, b1Input);
    expect(planB1.conflicts).toEqual([]);
    expect(planB1.kept).toBe(2);
    expect(planB1.fresh).toEqual(['@acme/app-b1@1.0.0']);
    expect(planB1.need.public).not.toContain('deps/pkg@1.0.0/index.js');
    expect(planB1.need.public).not.toContain('deps/pkg@1.0.0/index.json');
    expect(planB1.need.public).not.toContain('deps/pkg@1.0.0/sub.js');
    expect(planB1.need.public).not.toContain('deps/pkg@1.0.0/sub.json');
    expect(planB1.need.private).not.toContain('deps/pkg@1.0.0/index.js.map');
    expect(planB1.need.private).not.toContain('deps/pkg@1.0.0/sub.js.map');

    const relB1 = await release(stores1, b1Input);
    expect(relB1.kept).toBe(2);
    await checkKeptManifest(stores1.public, 'app-b1', '.js');
    expect(new TextDecoder().decode(stores1.public.objects.get('deps/pkg@1.0.0/index.js')?.body)).toBe(originalIndexBytes);
    expect(new TextDecoder().decode(stores1.public.objects.get('deps/pkg@1.0.0/sub.js')?.body)).toBe(originalSubBytes);

    // Direction 2: deps/pkg@1.0.0/index.js & deps/pkg@1.0.0/sub.js stored -> pkg/index & pkg/sub built
    const stores2 = { public: createMemStore(), private: createMemStore() };
    await release(stores2, b1Input);
    const a1Input = toReleaseInput(appA1);
    const planA1 = await planRelease(stores2, a1Input);
    expect(planA1.conflicts).toEqual([]);
    expect(planA1.kept).toBe(2);
    expect(planA1.fresh).toEqual(['@acme/app-a1@1.0.0']);
    const relA1 = await release(stores2, a1Input);
    expect(relA1.kept).toBe(2);
    await checkKeptManifest(stores2.public, 'app-a1', '');
    const relA1Again = await release(stores2, a1Input);
    if ('dryRun' in relA1Again) throw new Error('expected non-dryRun release result');
    expect(relA1Again.uploaded).toEqual({ public: 0, private: 0, prefabs: 0 });

    // Reproduce an old store where B recorded the discarded build's checksums
    // and only A was indexed. Releasing B alongside C must not copy them into C.
    const oldKey = '@acme/app-b1@1.0.0/manifest.json';
    const oldManifest = await (await stores2.public.get(oldKey)).text();
    await stores1.public.put(oldKey, oldManifest);
    await stores1.public.put('deps/index.json', initialDeps);
    const appC = await buildApp('app-c', importsWithExtension, exportsBoth);
    const combined = toReleaseInput(appC);
    combined.catalogs.public.push(...b1Input.catalogs.public.filter((entry) => !entry.id.startsWith('deps/')));
    await release(stores1, combined);
    await checkKeptManifest(stores1.public, 'app-c', '.js');
    expect(await (await stores1.public.get(oldKey)).text()).toBe(oldManifest);

    // A legacy manifest is the only source for imports no longer in the build.
    const legacy = { public: createMemStore(), private: createMemStore() };
    const aInput = toReleaseInput(appA1);
    await release(legacy, aInput);
    legacy.public.objects.delete('deps/index.json');
    const keyA = '@acme/app-a1@1.0.0/manifest.json';
    const manifestA = await (await legacy.public.get(keyA)).json();
    const lazy = {
      id: 'deps/lazy@1.0.0',
      reference: { type: 'package', specifier: 'lazy', version: '1.0.0' },
      integrity: await sriOf('old-lazy'),
    };
    await legacy.public.put('deps/lazy@1.0.0/lazy@1.0.0.js', 'old-lazy');
    const storedSub = manifestA.entities.find((entry: { id: string }) => entry.id === 'deps/pkg@1.0.0/sub');
    storedSub.lazyDependencies = [lazy.id];
    manifestA.entities.push(lazy);
    await legacy.public.put(keyA, JSON.stringify(manifestA));
    const legacyBuild = toReleaseInput(appB1);
    legacyBuild.catalogs.public.push(...aInput.catalogs.public.filter((entry) => !entry.id.startsWith('deps/')));
    await release(legacy, legacyBuild);
    const manifestB = await (await legacy.public.get(oldKey)).json();
    expect(manifestB.entities).toContainEqual(lazy);
    const backfilled = await (await legacy.public.get('deps/index.json')).json();
    expect(backfilled.entries[lazy.id]).toEqual(lazy);
    expect(await (await legacy.public.get(keyA)).json()).toEqual(manifestA);

    // Non-collision: root `pkg` (`deps/pkg@1.0.0/pkg@1.0.0.js`) and subpath `pkg/index` (`deps/pkg@1.0.0/index.js`) coexist cleanly
    const appRootAndIndex = await buildApp(
      'app-root-and-index',
      ['import { rootVal } from \'pkg\';', 'import { rootVal as idxVal } from \'pkg/index\';', 'void rootVal; void idxVal;'],
      exportsBoth,
    );
    expect(appRootAndIndex.fs.get('public/deps/pkg@1.0.0/pkg@1.0.0.js')).toBeDefined();
    expect(appRootAndIndex.fs.get('public/deps/pkg@1.0.0/pkg@1.0.0.json')).toBeDefined();
    expect(appRootAndIndex.fs.get('private/deps/pkg@1.0.0/pkg@1.0.0.js.map')).toBeDefined();
    expect(appRootAndIndex.fs.get('public/deps/pkg@1.0.0/index.js')).toBeDefined();
    expect(appRootAndIndex.fs.get('public/deps/pkg@1.0.0/index.json')).toBeDefined();
    expect(appRootAndIndex.fs.get('private/deps/pkg@1.0.0/index.js.map')).toBeDefined();

    // Releasing root `pkg` into `stores1` (which already holds `deps/pkg@1.0.0/index.js`) plans root `pkg@1.0.0` as fresh and leaves `index.js` untouched
    const appRootOnly = await buildApp('app-root-only', ['import { rootVal } from \'pkg\';', 'void rootVal;'], exportsBoth);
    const rootOnlyInput = toReleaseInput(appRootOnly);
    const planRoot = await planRelease(stores1, rootOnlyInput);
    expect(planRoot.conflicts).toEqual([]);
    expect(planRoot.kept).toBe(0);
    expect(planRoot.fresh).toEqual(expect.arrayContaining(['@acme/app-root-only@1.0.0', 'pkg@1.0.0']));
    const relRoot = await release(stores1, rootOnlyInput);
    expect(relRoot.kept).toBe(0);
    expect(stores1.public.objects.has('deps/pkg@1.0.0/pkg@1.0.0.js')).toBe(true);
    expect(new TextDecoder().decode(stores1.public.objects.get('deps/pkg@1.0.0/index.js')?.body)).toBe(originalIndexBytes);
  });

  it('detects conflicts for local dependency aliases with different bytes', async () => {
    const localBuiltNew = [
      {
        id: 'deps/local-lib@1.0.0/sub.js',
        reference: { type: 'package', specifier: 'local-lib/sub.js', version: '1.0.0' },
        integrity: 'sha256-new-bytes',
        local: true,
      },
    ];
    const localStoredOld = [
      {
        id: 'deps/local-lib@1.0.0/sub',
        reference: { type: 'package', specifier: 'local-lib/sub', version: '1.0.0' },
        integrity: 'sha256-old-bytes',
        local: true,
      },
    ];
    const conflictBothLocal = releasePlan(localStoredOld, localBuiltNew);
    expect(conflictBothLocal.conflicts).toEqual([
      { id: 'deps/local-lib@1.0.0/sub.js', release: 'package local-lib/sub.js@1.0.0' },
    ]);
    expect(conflictBothLocal.kept).toEqual([]);

    const conflictStoredLocal = releasePlan(localStoredOld, [
      {
        id: 'deps/local-lib@1.0.0/sub.js',
        reference: { type: 'package', specifier: 'local-lib/sub.js', version: '1.0.0' },
        integrity: 'sha256-new-bytes',
      },
    ]);
    expect(conflictStoredLocal.conflicts).toEqual([
      { id: 'deps/local-lib@1.0.0/sub.js', release: 'package local-lib/sub.js@1.0.0' },
    ]);

    const sameBytesLocal = releasePlan(localStoredOld, [
      {
        id: 'deps/local-lib@1.0.0/sub.js',
        reference: { type: 'package', specifier: 'local-lib/sub.js', version: '1.0.0' },
        integrity: 'sha256-old-bytes',
        local: true,
      },
    ]);
    expect(sameBytesLocal.conflicts).toEqual([]);
    expect(sameBytesLocal.same).toEqual(['deps/local-lib@1.0.0/sub.js']);

    const stores = {
      public: createMemStore({
        'index.json': { body: JSON.stringify({ version: 1, palettes: {} }) },
        'deps/index.json': {
          body: JSON.stringify({ version: 1, entries: Object.fromEntries(localStoredOld.map((e) => [e.id, e])) }),
        },
      }),
      private: createMemStore({ 'index.json': { body: JSON.stringify({ version: 1, palettes: {} }) } }),
    };
    const plan = await planRelease(stores, {
      catalogs: { public: localBuiltNew, private: [] },
      files: { public: ['deps/local-lib@1.0.0/sub.js', 'deps/local-lib@1.0.0/sub.json'], private: [] },
      read: () => Promise.resolve(null),
    });
    expect(plan.conflicts).toEqual([
      { id: 'deps/local-lib@1.0.0/sub.js', release: 'package local-lib/sub.js@1.0.0' },
    ]);
  });

  it('refuses intra-build dependency alias conflicts to distinct files and cleanly deduplicates identical-target aliases', async () => {
    const engine = await createEsbuildEngine();

    // Conflict: ./sub -> ./a.js and ./sub.js -> ./b.js
    const conflictFs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/conflict-app:',
        '    dependencies:',
        '      pkg:',
        '        specifier: 1.0.0',
        '        version: 1.0.0',
      ].join('\n'),
      '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/package.json': JSON.stringify({
        name: 'pkg',
        version: '1.0.0',
        exports: { './sub': './a.js', './sub.js': './b.js' },
      }),
      '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/a.js': 'export const a = 1;',
      '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/b.js': 'export const b = 2;',
      '/repo/apps/conflict-app/package.json': JSON.stringify({
        name: '@acme/conflict-app',
        version: '1.0.0',
        dependencies: { pkg: '1.0.0' },
        exports: { './card': './tiles/card/card.component.ts' },
        mosetta: { title: 'Conflict App' },
      }),
      '/repo/apps/conflict-app/tiles/card/card.component.ts': [
        'import { a } from \'pkg/sub\';',
        'import { b } from \'pkg/sub.js\';',
        'export default function Card() { return a + b; }',
      ].join('\n'),
    });
    const conflictCatalog = scanCatalog({
      fileSystem: conflictFs,
      root: '/repo/apps/conflict-app',
      frameworkDir: '/repo/packages/build',
      includeDev: false,
    });
    await expect(build('/repo/apps/conflict-app', {
      mode: 'production',
      log: () => {},
      fileSystem: conflictFs,
      resolver: new PackagesResolver({ fileSystem: conflictFs, catalog: conflictCatalog }),
      engine,
      frameworkDir: '/repo/packages/build',
    })).rejects.toThrow(/artifact key conflict/);

    // Identical target: ./sub -> ./sub.js and ./sub.js -> ./sub.js
    const sameTargetFs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/same-target:',
        '    dependencies:',
        '      pkg:',
        '        specifier: 1.0.0',
        '        version: 1.0.0',
      ].join('\n'),
      '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/package.json': JSON.stringify({
        name: 'pkg',
        version: '1.0.0',
        exports: { './sub': './sub.js', './sub.js': './sub.js' },
      }),
      '/repo/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/sub.js': 'export const val = "shared";',
      '/repo/apps/same-target/package.json': JSON.stringify({
        name: '@acme/same-target',
        version: '1.0.0',
        dependencies: { pkg: '1.0.0' },
        exports: { './card': './tiles/card/card.component.ts' },
        mosetta: { title: 'Same Target' },
      }),
      '/repo/apps/same-target/tiles/card/card.component.ts': [
        'import { val as v1 } from \'pkg/sub\';',
        'import { val as v2 } from \'pkg/sub.js\';',
        'export default function Card() { return v1 + v2; }',
      ].join('\n'),
    });
    const sameTargetCatalog = scanCatalog({
      fileSystem: sameTargetFs,
      root: '/repo/apps/same-target',
      frameworkDir: '/repo/packages/build',
      includeDev: false,
    });
    const builtSame = await build('/repo/apps/same-target', {
      mode: 'production',
      log: () => {},
      fileSystem: sameTargetFs,
      resolver: new PackagesResolver({ fileSystem: sameTargetFs, catalog: sameTargetCatalog }),
      engine,
      frameworkDir: '/repo/packages/build',
    });

    const pubCatalog = collectSideCatalog(builtSame.fs.files, 'public') as Array<{ id: string; integrity?: string }>;
    const actualSubSri = await sriOf(builtSame.fs.get('public/deps/pkg@1.0.0/sub.js') as string);
    expect(pubCatalog.find((e) => e.id === 'deps/pkg@1.0.0/sub')?.integrity).toBe(actualSubSri);
    expect(pubCatalog.find((e) => e.id === 'deps/pkg@1.0.0/sub.js')?.integrity).toBe(actualSubSri);

    const stores = { public: createMemStore(), private: createMemStore() };
    const releaseInput = toReleaseInput(builtSame);
    const r1 = await release(stores, releaseInput);
    if ('dryRun' in r1) throw new Error('expected non-dryRun release result');
    const r1Uploaded = r1.uploaded as { public: number; private: number; prefabs: number };
    expect(r1Uploaded.public).toBeGreaterThan(0);
    const r2 = await release(stores, releaseInput);
    if ('dryRun' in r2) throw new Error('expected non-dryRun release result');
    expect(r2.uploaded).toEqual({ public: 0, private: 0, prefabs: 0 });
  });

  it('compiles .tsx server facets with top-level jsx: automatic instead of React.createElement', async () => {
    const fs = makeMemFs({
      '/repo/pnpm-lock.yaml': [
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  apps/tsx-server:',
        '    dependencies:',
        '      react:',
        '        specifier: 19.2.0',
        '        version: 19.2.0',
      ].join('\n'),
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/package.json': JSON.stringify({
        name: 'react',
        version: '19.2.0',
        exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js' },
      }),
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/index.js': 'export const version = "19.2.0";',
      '/repo/node_modules/.pnpm/react@19.2.0/node_modules/react/jsx-runtime.js': 'export function jsx(type, props) { return { $$jsxRuntime: true, type, props }; }\nexport const jsxs = jsx;\nexport const Fragment = Symbol.for("react.fragment");',
      '/repo/apps/tsx-server/package.json': JSON.stringify({
        name: '@acme/tsx-server',
        version: '1.0.0',
        dependencies: { react: '19.2.0' },
        exports: { './api': { 'mosetta:server': './tiles/api/api.server.tsx' } },
        mosetta: { title: 'TSX Server' },
      }),
      '/repo/apps/tsx-server/tiles/api/api.server.tsx': 'export default async function handler() { return <div>ok</div>; }',
    });

    const catalog = scanCatalog({
      fileSystem: fs,
      root: '/repo/apps/tsx-server',
      frameworkDir: '/repo/packages/build',
      includeDev: false,
    });
    const engine = await createEsbuildEngine();
    const built = await build('/repo/apps/tsx-server', {
      mode: 'production',
      log: () => {},
      fileSystem: fs,
      resolver: new PackagesResolver({ fileSystem: fs, catalog }),
      engine,
      frameworkDir: '/repo/packages/build',
    });

    const serverJs = built.fs.get('private/@acme/tsx-server@1.0.0/api/api.server.mjs') as string;
    expect(serverJs).toBeDefined();
    expect(serverJs).not.toContain('React.createElement');
    expect(serverJs).toContain('$$jsxRuntime');
  });
});
