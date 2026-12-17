import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { extractEditorPreviewSize, normalizeComponentExtensions, normalizeEditorPreviewSize } from '../../build/src/preflight.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { frameworkResolutions } from '../../cli/src/scanner.mjs';
import { buildSideCatalog } from '../../core/src/catalog.mjs';

const nodeFS = new NodeFileSystem();
const frameworkDir = path.resolve(import.meta.dirname, '../../..');
const enginePromise = createEsbuildEngine();
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFixture(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-preview-size-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'preview-demo',
    version: '1.0.0',
    type: 'module',
    mosetta: { title: 'Preview Demo' },
    exports: { './*': './tiles/*/*.component.tsx' },
    dependencies: {
      react: '19.2.0',
      'react-dom': '19.2.0',
      '@mosetta/react': '0.0.60',
    },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'preview-demo',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: { '': { name: 'preview-demo', version: '1.0.0' } },
  }, null, 2));
  fs.symlinkSync(path.resolve(import.meta.dirname, '../../cli/node_modules'), path.join(dir, 'node_modules'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const catalog = {
    ...scanCatalog({ fileSystem: nodeFS, root: dir, frameworkDir, includeDev: false, log: () => undefined }),
    framework: frameworkResolutions(),
  };
  const resolver = new PackagesResolver({ fileSystem: nodeFS, catalog });
  return { dir, resolver };
}

describe('PM-0010 IEditorSide.previewSize extraction and manifest propagation', () => {
  it('validates preset and explicit object previewSize values and rejects malformed ones', () => {
    expect(normalizeEditorPreviewSize('demo@1.0.0/hero/editor', { previewSize: undefined })).toBeUndefined();
    expect(normalizeEditorPreviewSize('demo@1.0.0/badge/editor', { previewSize: 'compact' })).toBe('compact');
    expect(normalizeEditorPreviewSize('demo@1.0.0/card/editor', { previewSize: 'card' })).toBe('card');
    expect(normalizeEditorPreviewSize('demo@1.0.0/hero/editor', { previewSize: 'wide' })).toBe('wide');
    expect(normalizeEditorPreviewSize('demo@1.0.0/banner/editor', { previewSize: { width: 960 } })).toEqual({ width: 960 });
    expect(normalizeEditorPreviewSize('demo@1.0.0/banner/editor', { previewSize: { width: 960, height: 320 } })).toEqual({ width: 960, height: 320 });

    for (const bad of ['huge', '', 42, [], null, {}, { width: 0 }, { width: -100 }, { width: Number.NaN }, { width: 600, height: 0 }, { width: 600, height: -5 }]) {
      expect(() => normalizeEditorPreviewSize('demo@1.0.0/bad/editor', { previewSize: bad })).toThrow(/INVALID_PREVIEW_SIZE/);
    }
  });

  it('extracts previewSize from passive factory editor modules without running unrelated imports', async () => {
    const jsCode = `(globalThis.__mosetta__=globalThis.__mosetta__||{})["demo@1.0.0/hero/editor"]=[function(require,exports,module){
      const ed = require("deps/@mosetta/react/editor@0.0.60");
      module.exports = { default: ed.defineEditorSide({ preview: "self", previewSize: "wide" }) };
    },["deps/@mosetta/react/editor@0.0.60"]];`;
    const extracted = await extractEditorPreviewSize({ jsCode, full: 'demo@1.0.0/hero/editor', evaluate: evaluateModule });
    expect(extracted.loadError).toBeNull();
    expect(extracted.previewSize).toBe('wide');
  });

  it('propagates previewSize from editor entity to paired component entity in buildSideCatalog', () => {
    const { manifests } = buildSideCatalog([
      {
        id: 'demo@1.0.0/hero/component',
        reference: { namespace: 'demo', name: 'hero', type: 'component', version: '1.0.0' },
        dependencies: [],
      },
      {
        id: 'demo@1.0.0/hero/editor',
        reference: { namespace: 'demo', name: 'hero', type: 'editor', version: '1.0.0' },
        previewSize: { width: 1024, height: 420 },
        dependencies: [],
      },
    ]);
    const manifest = manifests.get('demo@1.0.0/manifest.json');
    const component = manifest?.entities.find((e) => e.id === 'demo@1.0.0/hero/component') as Record<string, unknown> | undefined;
    const editor = manifest?.entities.find((e) => e.id === 'demo@1.0.0/hero/editor') as Record<string, unknown> | undefined;
    expect(component?.hasEditor).toBe(true);
    expect(component?.previewSize).toEqual({ width: 1024, height: 420 });
    expect(editor?.previewSize).toEqual({ width: 1024, height: 420 });
  });

  it('emits previewSize into both editor and component descriptors in built release manifest', async () => {
    const fixture = makeFixture({
      'tiles/badge/badge.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
      `,
      'tiles/badge/badge.editor.tsx': `
        import { defineEditorSide } from '@mosetta/react/editor';
        export default defineEditorSide({ preview: 'self', previewSize: 'compact' });
      `,
      'tiles/hero/hero.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
      `,
      'tiles/hero/hero.editor.tsx': `
        import { defineEditorSide } from '@mosetta/react/editor';
        export default defineEditorSide({ preview: 'self', previewSize: { width: 1024, height: 400 } });
      `,
    });

    const snapshot = await build(fixture.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixture.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    });

    const manifestRaw = snapshot.fs.get('public/preview-demo@1.0.0/manifest.json');
    expect(manifestRaw).toBeDefined();
    const manifest = JSON.parse(Buffer.from(manifestRaw).toString('utf8')) as {
      entities: Array<{ id: string; previewSize?: unknown; hasEditor?: boolean }>;
    };
    const badgeComp = manifest.entities.find((e) => e.id === 'preview-demo@1.0.0/badge/component');
    const badgeEd = manifest.entities.find((e) => e.id === 'preview-demo@1.0.0/badge/editor');
    const heroComp = manifest.entities.find((e) => e.id === 'preview-demo@1.0.0/hero/component');
    const heroEd = manifest.entities.find((e) => e.id === 'preview-demo@1.0.0/hero/editor');

    expect(badgeComp?.previewSize).toBe('compact');
    expect(badgeEd?.previewSize).toBe('compact');
    expect(heroComp?.previewSize).toEqual({ width: 1024, height: 400 });
    expect(heroEd?.previewSize).toEqual({ width: 1024, height: 400 });
  });

  it('rejects invalid previewSize during build preflight', async () => {
    const fixture = makeFixture({
      'tiles/broken/broken.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
      `,
      'tiles/broken/broken.editor.tsx': `
        import { defineEditorSide } from '@mosetta/react/editor';
        export default defineEditorSide({ preview: 'self', previewSize: 'enormous' as 'wide' });
      `,
    });

    await expect(build(fixture.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixture.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/INVALID_PREVIEW_SIZE/);
  });
});

describe('variantSlotSwitch component descriptor', () => {
  it('emits only the keys declared by an ordinary palette in the release catalog', async () => {
    const fixture = makeFixture({
      'tiles/switcher/switcher.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({
          Component() { return null; }, defaultSettings() { return {}; },
          variantSlotSwitch: { settingKey: 'experiment', defaultBranchKey: 'fallback', ignored: true },
        });
      `,
    });
    const snapshot = await build(fixture.dir, {
      mode: 'production', fileSystem: nodeFS, resolver: fixture.resolver, engine: await enginePromise,
      frameworkDir, evaluate: evaluateModule, log: () => undefined,
    });
    const manifest = JSON.parse(Buffer.from(snapshot.fs.get('public/preview-demo@1.0.0/manifest.json')).toString('utf8')) as {
      entities: { id: string; variantSlotSwitch?: unknown }[];
    };
    const component = manifest.entities.find((e) => e.id === 'preview-demo@1.0.0/switcher/component');
    expect(component?.variantSlotSwitch).toEqual({ settingKey: 'experiment', defaultBranchKey: 'fallback' });
  });

  it('accepts a setting key alone and rejects invalid declarations', () => {
    const id = 'demo@1.0.0/switcher/component';
    const minimal = { settingKey: 'test' };
    expect(normalizeComponentExtensions(id, { variantSlotSwitch: minimal }).variantSlotSwitch).toEqual(minimal);
    for (const bad of [false, null, [], {}, { settingKey: '' }, { settingKey: 'split', defaultBranchKey: 3 }]) {
      expect(() => normalizeComponentExtensions(id, { variantSlotSwitch: bad })).toThrow(/INVALID_VARIANT_SLOT_SWITCH/);
    }
  });
});
