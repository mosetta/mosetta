import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { normalizeComponentPrivate } from '../../build/src/preflight.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { frameworkResolutions } from '../../cli/src/scanner.mjs';
import { buildSideCatalog } from '../../core/src/catalog.mjs';
import { parseSiteManifest } from '../../content/src/manifest';
import { privateTileIdsOf, rootsEntryOf } from '../../content/src/roots';

const nodeFS = new NodeFileSystem();
const frameworkDir = path.resolve(import.meta.dirname, '../../..');
const enginePromise = createEsbuildEngine();
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFixture(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-private-tile-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'private-demo',
    version: '1.0.0',
    type: 'module',
    mosetta: { title: 'Private Demo' },
    exports: { './*': './tiles/*/*.component.tsx' },
    dependencies: {
      react: '19.2.0',
      'react-dom': '19.2.0',
      '@mosetta/react': '0.0.60',
    },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'private-demo',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: { '': { name: 'private-demo', version: '1.0.0' } },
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

describe('PM-0085 tile private?: boolean descriptor extraction and manifest bubbling', () => {
  it('validates boolean private values and rejects non-boolean ones', () => {
    expect(normalizeComponentPrivate('demo@1.0.0/a/component', {})).toBeUndefined();
    expect(normalizeComponentPrivate('demo@1.0.0/a/component', { isPrivate: false })).toBeUndefined();
    expect(normalizeComponentPrivate('demo@1.0.0/a/component', { isPrivate: true })).toBe(true);
    for (const bad of ['yes', 1, 0, null, {}, []]) {
      expect(() => normalizeComponentPrivate('demo@1.0.0/bad/component', { isPrivate: bad })).toThrow(/INVALID_PRIVATE_FLAG/);
    }
  });

  it('extracts private: true on component and root tiles into built release manifests', async () => {
    const fixture = makeFixture({
      'tiles/secret/secret.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; }, private: true });
      `,
      'tiles/publicCard/publicCard.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
      `,
      'tiles/explicitPublic/explicitPublic.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; }, private: false });
      `,
      'tiles/privRoot/privRoot.component.tsx': `
        import { defineRootComponentSide } from '@mosetta/react';
        export default defineRootComponentSide({ Component() { return null; }, mount: () => ({ render() {}, unmount() {} }), private: true });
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

    const manifestRaw = snapshot.fs.get('public/private-demo@1.0.0/manifest.json');
    expect(manifestRaw).toBeDefined();
    const manifest = JSON.parse(Buffer.from(manifestRaw).toString('utf8')) as {
      entities: Array<{ id: string; private?: boolean }>;
    };

    const secret = manifest.entities.find((e) => e.id === 'private-demo@1.0.0/secret/component');
    const pub = manifest.entities.find((e) => e.id === 'private-demo@1.0.0/publicCard/component');
    const explicitPub = manifest.entities.find((e) => e.id === 'private-demo@1.0.0/explicitPublic/component');
    const privRoot = manifest.entities.find((e) => e.id === 'private-demo@1.0.0/privRoot/component');

    expect(secret?.private).toBe(true);
    expect(pub?.private).toBeUndefined();
    expect(explicitPub?.private).toBeUndefined();
    expect(privRoot?.private).toBe(true);

    const sideCatalog = buildSideCatalog([
      { id: 'private-demo@1.0.0/secret/component', reference: { namespace: 'private-demo', name: 'secret', type: 'component', version: '1.0.0' }, private: true, dependencies: [] },
      { id: 'private-demo@1.0.0/publicCard/component', reference: { namespace: 'private-demo', name: 'publicCard', type: 'component', version: '1.0.0' }, dependencies: [] },
    ]);
    const sideManifest = sideCatalog.manifests.get('private-demo@1.0.0/manifest.json');
    expect(sideManifest?.entities.find((e) => e.id === 'private-demo@1.0.0/secret/component')?.private).toBe(true);
    expect(sideManifest?.entities.find((e) => e.id === 'private-demo@1.0.0/publicCard/component')?.private).toBeUndefined();
  });

  it('rejects non-boolean private declarations during build preflight', async () => {
    const fixture = makeFixture({
      'tiles/broken/broken.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; }, private: 'yes' as unknown as boolean });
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
    })).rejects.toThrow(/INVALID_PRIVATE_FLAG/);
  });

  it('bubbles private: true from private tiles, private prefabs, or manual page override into roots and manifest routes', () => {
    const privateTiles = privateTileIdsOf([
      { id: '@acme/private-demo@1.0.0/secretPanel/component', private: true },
      { id: '@acme/private-demo@1.0.0/publicCard/component' },
    ]);

    const pageWithPrivateTile = rootsEntryOf('pages', {
      id: 'account',
      reference: '@acme/private-demo@1.0.0/publicCard',
      pattern: '/account',
      ssr: true,
      children: [{ id: 'c1', reference: '@acme/private-demo@1.0.0/secretPanel', children: [] }],
    }, { privateTiles });
    expect(pageWithPrivateTile.private).toBe(true);

    const publicPage = rootsEntryOf('pages', {
      id: 'home',
      reference: '@acme/private-demo@1.0.0/publicCard',
      pattern: '/',
      ssr: true,
      children: [],
    }, { privateTiles });
    expect(publicPage.private).toBeUndefined();

    const manualPrivatePage = rootsEntryOf('pages', {
      id: 'manual',
      reference: '@acme/private-demo@1.0.0/publicCard',
      pattern: '/manual',
      ssr: true,
      private: true,
      children: [],
    }, { privateTiles });
    expect(manualPrivatePage.private).toBe(true);

    const prefabWithPrivateTile = rootsEntryOf('prefabs', {
      root: {
        id: 'p1',
        reference: '@acme/private-demo@1.0.0/publicCard',
        children: [{ id: 'c1', reference: '@acme/private-demo@1.0.0/secretPanel', children: [] }],
      },
    }, { privateTiles });
    expect(prefabWithPrivateTile.private).toBe(true);

    const pageWithPrivatePrefab = rootsEntryOf('pages', {
      id: 'withPrefab',
      reference: '@acme/private-demo@1.0.0/publicCard',
      pattern: '/with-prefab',
      ssr: true,
      children: [{ id: 'u1', reference: 'site@live/userBar/prefab', children: [] }],
    }, { privateTiles, privatePrefabs: new Set(['userBar']) });
    expect(pageWithPrivatePrefab.private).toBe(true);

    const parsed = parseSiteManifest({
      version: 1,
      revision: 1,
      generation: 'g1',
      config: {},
      icon: null,
      routes: [
        { pattern: '/', name: 'home', rev: 1, blob: 'pages/home/versions/1.json' },
        { pattern: '/account', name: 'account', rev: 1, blob: 'pages/account/versions/1.json', private: true },
      ],
      gone: [],
      prefabs: {},
      roots: { v: 1, pages: { home: publicPage, account: pageWithPrivateTile }, prefabs: {} },
    });
    expect(parsed?.routes.find((r) => r.name === 'home')?.private).toBeUndefined();
    expect(parsed?.routes.find((r) => r.name === 'account')?.private).toBe(true);
    expect(parsed?.roots.pages.account?.private).toBe(true);
  });
});
