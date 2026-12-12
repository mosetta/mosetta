import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { frameworkResolutions } from '../../cli/src/scanner.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import {
  CATALOG_ENTRY_LIMIT,
  checkBundleSizeBudgets,
  checkCatalogBudget,
  checkClientFacetImports,
  checkForbiddenHostImports,
  checkServerFacetBundle,
  validateMosettaManifest,
} from '../../build/src/preflight.mjs';
import { planRelease } from '../../build/src/release.mjs';
import { checkPushSchemaCompatibility } from '../../cli/src/pushSchemaDiff.mjs';
import { ProjectScaffold } from '../../scaffold/src/scaffold';
import { ServiceDescriber } from '../../server-action/src/server/describe';
import { DiServerAction } from '../../server-action/src/server/definitions';
import { ServerActionToken } from '../../server-action/src/core/core';
import { settingsJsonSchema, z } from '../../settings/src/settings';

describe('PM-0033 build preflight rules', () => {
  it('hard-fails client facets importing node builtins, cloudflare:*, or DurableObject', () => {
    expect(() => checkClientFacetImports({ full: 'demo@1.0.0/card/component', rawImports: ['node:fs'] }))
      .toThrow(/FORBIDDEN_IMPORT.*node:fs/);
    expect(() => checkClientFacetImports({ full: 'demo@1.0.0/card/component', rawImports: ['cloudflare:workers'] }))
      .toThrow(/FORBIDDEN_IMPORT.*cloudflare:workers/);
    expect(() => checkClientFacetImports({ full: 'demo@1.0.0/card/component', rawImports: [], jsCode: 'class X extends DurableObject {}' }))
      .toThrow(/FORBIDDEN_IMPORT.*DurableObject/);
    expect(() => checkClientFacetImports({ full: 'demo@1.0.0/card/component', rawImports: ['react', '@mosetta/react'] }))
      .not.toThrow();
  });

  it('hard-fails server/ssr/migrations facets on cloudflare:*, DurableObject, forbidden Node builtins, and react-dom/client', () => {
    expect(() => checkServerFacetBundle({ full: 'demo@1.0.0/api/server', facet: 'server', jsCode: 'import { DurableObject } from "cloudflare:workers";' }))
      .toThrow(/FORBIDDEN_IMPORT.*cloudflare:workers/);
    expect(() => checkServerFacetBundle({ full: 'demo@1.0.0/api/server', facet: 'server', jsCode: 'import cp from "node:child_process";' }))
      .toThrow(/FORBIDDEN_IMPORT.*node:child_process/);
    expect(() => checkServerFacetBundle({ full: 'demo@1.0.0/api/server', facet: 'server', jsCode: 'import { createRoot } from "react-dom/client";' }))
      .toThrow(/FORBIDDEN_IMPORT.*react-dom\/client/);
    expect(() => checkServerFacetBundle({ full: 'demo@1.0.0/card/component', facet: 'migrations', jsCode: 'import fs from "node:fs"; export const migrations = {};' }))
      .toThrow(/FORBIDDEN_IMPORT.*node:fs/);
    expect(() => checkServerFacetBundle({ full: 'demo@1.0.0/api/server', facet: 'server', jsCode: 'import crypto from "node:crypto"; export default {};' }))
      .not.toThrow();
  });

  it('hard-fails ServerAction missing explicit authorize() during static description', () => {
    const token = new ServerActionToken<Record<string, never>, { ok: boolean }>({
      actionName: 'brokenAction',
      serverModuleName: 'demo',
    });

    class BrokenAction {
      createSchema({ builder }: { builder: typeof z }) {
        return builder.object({});
      }

      action() {
        return Promise.resolve({ ok: true });
      }
    }
    DiServerAction(token)(BrokenAction as never);

    expect(() => ServiceDescriber.describe([BrokenAction])).toThrow(/authorize/);
  });

  it('validates package.json#mosetta field types', () => {
    expect(() => validateMosettaManifest('package.json', { title: 123 })).toThrow(/INVALID_MANIFEST.*title/);
    expect(() => validateMosettaManifest('package.json', { internal: 'yes' })).toThrow(/INVALID_MANIFEST.*internal/);
    expect(() => validateMosettaManifest('package.json', { assetExtensions: ['svg'] })).toThrow(/INVALID_MANIFEST.*assetExtensions/);
    expect(() => validateMosettaManifest('package.json', { buildConfigWasm: true })).toThrow(/INVALID_MANIFEST.*buildConfigWasm/);
    expect(() => validateMosettaManifest('package.json', { title: 'Demo', internal: false, assetExtensions: ['.svg'], buildConfigWasm: { a: 'a-wasm' } }))
      .not.toThrow();
  });

  it('hard-fails catalog entries > 2350 and emits soft warnings on bundle size & approaching catalog limit', () => {
    expect(() => checkCatalogBudget({ publicCount: CATALOG_ENTRY_LIMIT, privateCount: 1 })).toThrow(/CATALOG_ENTRY_LIMIT/);
    const nearLimit = checkCatalogBudget({ publicCount: 2050, privateCount: 10 });
    expect(nearLimit.warnings).toHaveLength(1);
    expect(nearLimit.warnings[0].code).toBe('CATALOG_ENTRY_BUDGET');

    const bundleCheck = checkBundleSizeBudgets({
      report: {
        distributions: [{
          namespace: '@acme/kit',
          version: '1.0.0',
          modules: [{
            name: 'heavy',
            facets: [
              { facet: 'component', bytes: 300 * 1024 },
              { facet: 'server', bytes: 1200 * 1024 },
            ],
          }],
        }],
        dependencies: [{ specifier: 'big', version: '1.0.0', bytes: 900 * 1024 }],
      },
    });
    expect(bundleCheck.warnings.map((w) => w.code)).toEqual([
      'BUNDLE_SIZE_CLIENT',
      'BUNDLE_SIZE_SERVER',
      'BUNDLE_SIZE_TOTAL',
    ]);
  });
});

describe('PM-0033 push schema breaking-change diff & migrations verification', () => {
  const prevSchema = settingsJsonSchema(z.object({
    title: z.string(),
    tone: z.enum(['plain', 'accent', 'loud']),
  }));
  const nextSchema = settingsJsonSchema(z.object({
    heading: z.string(),
    tone: z.enum(['plain', 'accent']),
  }));

  function makeBuild(withMigration: boolean) {
    const id = '@acme/kit@1.1.0/card/component';
    const jsonKey = '@acme/kit@1.1.0/card/card.component.json';
    const migKey = '@acme/kit@1.1.0/card/component.migrations.mjs';
    const descriptor = {
      id,
      reference: { namespace: '@acme/kit', name: 'card', type: 'component', version: '1.1.0' },
      settings: nextSchema,
      defaultSettings: { heading: 'Hello', tone: 'plain' },
      ...(withMigration ? { migrations: { file: 'component.migrations.mjs', versions: ['1.1.0'] } } : {}),
    };
    const files = new Map<string, Uint8Array>([
      [jsonKey, new TextEncoder().encode(JSON.stringify(descriptor))],
    ]);
    if (withMigration) {
      files.set(
        migKey,
        new TextEncoder().encode('export const migrations = { "1.1.0": (s) => ({ heading: s.title ?? "Fallback", tone: s.tone === "loud" ? "accent" : (s.tone ?? "plain") }) };'),
      );
    }
    return {
      catalogs: { public: [descriptor], private: [] },
      files: { public: [...files.keys()], private: [] },
      read: (side: string, key: string) => Promise.resolve(side === 'public' ? (files.get(key) ?? null) : null),
    };
  }

  const plan = {
    previousReleases: [{
      pkg: '@acme/kit',
      version: '1.0.0',
      blocks: [{
        name: 'card',
        settings: prevSchema,
        defaultSettings: { title: 'Old title', tone: 'loud' },
      }],
    }],
  };

  it('refuses push when breaking schema change lacks migrations, unless --allow-breaking is passed', async () => {
    const build = makeBuild(false);
    await expect(checkPushSchemaCompatibility({ build, plan, allowBreaking: false }))
      .rejects.toThrow(/push refused: breaking settings schema change/);

    const logs: string[] = [];
    const allowed = await checkPushSchemaCompatibility({
      build,
      plan,
      allowBreaking: true,
      log: (line: string) => logs.push(line),
    });
    expect(allowed.breaking).toHaveLength(1);
    expect(logs.some((line) => line.includes('--allow-breaking'))).toBe(true);
  });

  it('passes push when breaking schema change is covered by a valid migrations chain', async () => {
    const build = makeBuild(true);
    const logs: string[] = [];
    const res = await checkPushSchemaCompatibility({
      build,
      plan,
      allowBreaking: false,
      evaluate: () => Promise.resolve({
        migrations: {
          '1.1.0': (s: Record<string, unknown>) => ({
            heading: typeof s.title === 'string' ? s.title : 'Fallback',
            tone: s.tone === 'loud' ? 'accent' : (s.tone ?? 'plain'),
          }),
        },
      }),
      log: (line: string) => logs.push(line),
    });
    expect(res.breaking).toHaveLength(0);
    expect(res.migrated).toHaveLength(1);
    expect(res.migrated[0].appliedSteps).toEqual(['1.1.0']);
    expect(logs.some((line) => line.includes('covered by migrations'))).toBe(true);
  });

  it('extracts previousReleases inside planRelease from public store', async () => {
    const publicMap = new Map<string, string>([
      ['index.json', JSON.stringify({
        version: 1,
        palettes: { '@acme/kit': { latest: '1.0.0', versions: ['1.0.0'] } },
      })],
      ['deps/index.json', JSON.stringify({ version: 1, entries: {} })],
      ['@acme/kit@1.0.0/manifest.json', JSON.stringify({
        version: 1,
        pkg: '@acme/kit',
        release: '1.0.0',
        entities: [{
          id: '@acme/kit@1.0.0/card/component',
          reference: { namespace: '@acme/kit', name: 'card', type: 'component', version: '1.0.0' },
          hasSettings: true,
          assets: [],
          dependencies: [],
        }],
      })],
      ['@acme/kit@1.0.0/card/card.component.json', JSON.stringify({
        id: '@acme/kit@1.0.0/card/component',
        reference: { namespace: '@acme/kit', name: 'card', type: 'component', version: '1.0.0' },
        settings: prevSchema,
        defaultSettings: { title: 'Hello', tone: 'plain' },
      })],
    ]);
    const makeStore = (map: Map<string, string>) => ({
      get: (key: string) => {
        const val = map.get(key);
        return Promise.resolve(val === undefined
          ? new Response('not found', { status: 404 })
          : new Response(val, { status: 200, headers: { etag: '"e1"' } }));
      },
      put: () => Promise.resolve(new Response('ok', { status: 200 })),
    });
    const planned = await planRelease(
      { public: makeStore(publicMap), private: makeStore(new Map()) },
      makeBuild(true),
    );
    expect(planned.previousReleases).toHaveLength(1);
    const prev = planned.previousReleases![0];
    expect(prev.version).toBe('1.0.0');
    expect(prev.blocks[0].name).toBe('card');
    expect(prev.blocks[0].defaultSettings).toEqual({ title: 'Hello', tone: 'plain' });
  });
});

describe('PM-0033 real build() end-to-end preflight enforcement', () => {
  const nodeFS = new NodeFileSystem();
  const enginePromise = createEsbuildEngine();
  const frameworkDir = path.resolve(import.meta.dirname, '../../cli');
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length) {
      const dir = tmpDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeFixture(files: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-preflight-'));
    tmpDirs.push(dir);
    const allFiles: Record<string, string> = {
      'package.json': JSON.stringify({
        name: '@acme/demo',
        version: '1.1.0',
        type: 'module',
        exports: { './card': './tiles/card/card.component.tsx' },
        dependencies: { '@mosetta/react': '0.0.55', '@mosetta/settings': '0.0.55' },
      }),
      'package-lock.json': JSON.stringify({
        name: '@acme/demo',
        version: '1.1.0',
        lockfileVersion: 3,
        packages: { '': { name: '@acme/demo', version: '1.1.0' } },
      }),
      ...files,
    };
    for (const [rel, content] of Object.entries(allFiles)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    const settingsEntry = path.resolve(import.meta.dirname, '../../settings/src/settings.ts');
    fs.symlinkSync(path.resolve(import.meta.dirname, '../../cli/node_modules'), path.join(dir, 'node_modules'));
    const catalog = {
      ...scanCatalog({ fileSystem: nodeFS, root: dir, frameworkDir, includeDev: false, log: () => undefined }),
      framework: {
        ...frameworkResolutions(),
        '@mosetta/settings': settingsEntry,
      },
    };
    const resolver = new PackagesResolver({ fileSystem: nodeFS, catalog });
    return { dir, resolver };
  }

  it('hard-fails real build() when defaultSettings() disagrees with *.settings.ts schema', async () => {
    const { dir, resolver } = makeFixture({
      'tiles/card/card.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({
          Component() { return null; },
          defaultSettings() { return { title: 42 }; },
        });
      `,
      'tiles/card/card.settings.ts': `
        import { z } from '@mosetta/settings';
        export const settings = z.object({ title: z.string() });
      `,
    });
    await expect(build(dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/INVALID_DEFAULT_SETTINGS/);
  });

  it('bundles tree-shaken component.migrations.mjs and records descriptor.defaultSettings when valid', async () => {
    const { dir, resolver } = makeFixture({
      'tiles/card/card.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({
          Component() { return null; },
          defaultSettings() { return { heading: 'Hi' }; },
        });
      `,
      'tiles/card/card.settings.ts': `
        import { defineMigrations, z } from '@mosetta/settings';
        export const settings = z.object({ heading: z.string() });
        export const migrations = defineMigrations({
          '1.1.0': (prev) => ({ heading: typeof prev.title === 'string' ? prev.title : 'Hi' }),
        });
      `,
    });
    const res = await build(dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    });
    const descRaw = res.fs.get('public/@acme/demo@1.1.0/card/card.component.json');
    expect(descRaw).toBeTruthy();
    const desc = JSON.parse(String(descRaw));
    expect(desc.defaultSettings).toEqual({ heading: 'Hi' });
    expect(desc.migrations).toEqual({ file: 'component.migrations.mjs', versions: ['1.1.0'] });
    expect(desc.assets).toContain('component.migrations.mjs');
    const migCode = String(res.fs.get('public/@acme/demo@1.1.0/card/component.migrations.mjs'));
    expect(migCode).toContain('1.1.0');
    expect(migCode).not.toContain('zod');
  });

  it('hard-fails real build() when client facet imports node:fs', async () => {
    const { dir, resolver } = makeFixture({
      'tiles/card/card.component.tsx': `
        import fs from 'node:fs';
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({
          Component() { return String(typeof fs); },
        });
      `,
    });
    await expect(build(dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/FORBIDDEN_IMPORT.*node:fs/);
  });

  it('PM-0031 / PM-0055: blocks user tiles from importing internal host packages, internal subpaths, and @mosetta/react/editor outside editor facets', () => {
    for (const forbidden of [
      '@mosetta/server',
      '@mosetta/server/factoryGate',
      '@mosetta/stores',
      '@mosetta/identity',
      '@mosetta/build',
      '@mosetta/build/release',
      '@mosetta/router',
      '@mosetta/router/core',
      '@mosetta/runtime/client',
      '@mosetta/runtime/bootstrap',
      '@mosetta/runtime/dom',
      '@mosetta/core/naming',
      '@mosetta/core/catalog',
      '@mosetta/core/internal',
      '@mosetta/core/internal/foo',
      '@mosetta/react/internal',
      '@mosetta/react/ssr',
      '@mosetta/react/mosaic',
      '@mosetta/server-action/internal',
      '@mosetta/server-action/client',
      '@mosetta/server-action/mcp',
      '@mosetta/server-action/access',
      '@mosetta/settings/check',
      '@mosetta/settings/portable',
      '@mosetta/content',
      '@mosetta/content/manifest',
      '@mosetta/content/i18n-host',
      '@mosetta/content/host',
    ]) {
      expect(() => checkForbiddenHostImports({ full: 'acme@1.0.0/card/component', facet: 'component', imports: [forbidden] }), forbidden)
        .toThrow(/FORBIDDEN_HOST_IMPORT/);
    }

    // PM-0055: @mosetta/react/editor is forbidden in component & server facets of user palettes
    expect(() => checkForbiddenHostImports({ full: 'acme@1.0.0/card/component', facet: 'component', imports: ['@mosetta/react/editor'] }))
      .toThrow(/FORBIDDEN_HOST_IMPORT.*@mosetta\/react\/editor/);
    expect(() => checkForbiddenHostImports({ full: 'acme@1.0.0/card/server', facet: 'server', imports: ['@mosetta/react/editor'] }))
      .toThrow(/FORBIDDEN_HOST_IMPORT.*@mosetta\/react\/editor/);
    // Allowed in *.editor.* facets
    expect(() => checkForbiddenHostImports({ full: 'acme@1.0.0/card/editor', facet: 'editor', imports: ['@mosetta/react/editor'] }))
      .not.toThrow();

    // Internal / base / service palettes (allowHostSeams) retain access to host seams
    expect(() => checkForbiddenHostImports({
      full: '@mosetta/editor@1.0.0/canvas/component',
      facet: 'component',
      imports: ['@mosetta/identity', '@mosetta/react/internal', '@mosetta/react/editor', '@mosetta/core/naming', '@mosetta/runtime/client'],
      internalPalette: true,
    })).not.toThrow();

    // Public Author SDK imports pass cleanly for external user tiles
    expect(() => checkForbiddenHostImports({
      full: 'acme@1.0.0/card/component',
      facet: 'component',
      imports: [
        '@mosetta/react',
        '@mosetta/react/server-action',
        '@mosetta/react/start',
        '@mosetta/settings',
        '@mosetta/di',
        '@mosetta/server-action/core',
        '@mosetta/server-action/server',
        '@mosetta/core',
        '@mosetta/content/i18n',
      ],
    })).not.toThrow();
  });

  it('PM-0031 / PM-0055: hard-fails real build() when user client or server tile imports host seams or @mosetta/react/editor in wrong facet', async () => {
    const clientBad = makeFixture({
      'tiles/card/card.component.tsx': `
        import { ComponentErrorHandler } from '@mosetta/react/internal';
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({
          Component() { return String(typeof ComponentErrorHandler); },
        });
      `,
    });
    await expect(build(clientBad.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: clientBad.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/FORBIDDEN_HOST_IMPORT.*@mosetta\/react\/internal/);

    const editorInComponent = makeFixture({
      'tiles/card/card.component.tsx': `
        import { useSettingsDraft } from '@mosetta/react/editor';
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({
          Component() { return String(typeof useSettingsDraft); },
        });
      `,
    });
    await expect(build(editorInComponent.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: editorInComponent.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/FORBIDDEN_HOST_IMPORT.*@mosetta\/react\/editor/);

    const namingInComponent = makeFixture({
      'tiles/card/card.component.tsx': `
        import { parseTileId } from '@mosetta/core/naming';
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({
          Component() { return String(typeof parseTileId); },
        });
      `,
    });
    await expect(build(namingInComponent.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: namingInComponent.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/FORBIDDEN_HOST_IMPORT.*@mosetta\/core\/naming/);

    const editorInEditorOk = makeFixture({
      'tiles/card/card.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
      `,
      'tiles/card/card.editor.tsx': `
        import { defineEditorSide, useSettingsDraft } from '@mosetta/react/editor';
        export default defineEditorSide({
          Component() { const { draft } = useSettingsDraft(); return String(Boolean(draft)); },
        });
      `,
    });
    await expect(build(editorInEditorOk.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: editorInEditorOk.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).resolves.toBeTruthy();

    const serverBad = makeFixture({
      'tiles/card/card.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; } });
      `,
      'tiles/card/card.server.ts': `
        import { StoreConnectors } from '@mosetta/stores';
        import { defineServerSide } from '@mosetta/server-action/server';
        export const ref = StoreConnectors;
        export default defineServerSide({ services: [] });
      `,
    });
    await expect(build(serverBad.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: serverBad.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/FORBIDDEN_HOST_IMPORT.*@mosetta\/stores/);
  });

  it('PM-0031: fresh scaffolded project (create-mosetta) uses strictly frozen public Author SDK imports', () => {
    const allowedAuthorSdk = new Set([
      '@mosetta/react',
      '@mosetta/react/editor',
      '@mosetta/react/server-action',
      '@mosetta/react/start',
      '@mosetta/settings',
      '@mosetta/di',
      '@mosetta/server-action/core',
      '@mosetta/server-action/server',
      '@mosetta/core',
      '@mosetta/content/i18n',
      '@mosetta/testing',
      '@mosetta/ui-kit-react',
      '@mosetta/blog-kit',
      '@mosetta/i18n-kit',
    ]);
    const importRe = /\b(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?['"](@mosetta\/[^'"]+)['"]/g;
    const scaffold = new ProjectScaffold();
    let totalFilesChecked = 0;
    for (const template of ['starter', 'blog', 'blank'] as const) {
      const files = scaffold.generate({ name: `demo-${template}`, template });
      for (const [filePath, content] of files.entries()) {
        if (!/\.(?:ts|tsx|js|mjs|jsx)$/.test(filePath)) continue;
        totalFilesChecked++;
        importRe.lastIndex = 0;
        let match;
        while ((match = importRe.exec(content)) !== null) {
          const spec = match[1];
          expect(allowedAuthorSdk.has(spec), `${template}:${filePath} imported non-SDK specifier "${spec}"`).toBe(true);
        }
      }
    }
    expect(totalFilesChecked).toBeGreaterThan(0);
  });
});
