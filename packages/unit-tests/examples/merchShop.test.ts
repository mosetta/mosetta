import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { packageDirOf } from '../../build/src/packagesResolver.mjs';
import { loadLockEdges } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { NodeFileSystem } from '../../cli/src/host/nodeFileSystem.mjs';
import { frameworkFileOf } from '../../cli/src/scanner.mjs';
import { SPA_CONFIG_FORMAT } from '../../cli/src/spaBuild.mjs';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { gunzip, gzip, parseTar, writeTar } from '../../tar/src/tar.mjs';
import type { ITarEntry } from '../../tar/src/tar.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..');
const EXAMPLE_ROOT = path.join(REPO_ROOT, 'examples', 'merch-shop');
const SHOP_UI_KIT_DIR = path.join(EXAMPLE_ROOT, 'shop-ui-kit');
const MERCH_STORE_DIR = path.join(EXAMPLE_ROOT, 'merch-store');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractInlineScript(html: string): string {
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error('expected inline <script> tag');
  return match[1];
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * Wraps `NodeFileSystem` with a virtual `examples/merch-shop/package-lock.json` linking the
 * example's dependencies to the monorepo's workspace packages and installed React/Zod packages,
 * because `examples/` is intentionally kept outside `pnpm-workspace.yaml`.
 */
function withMonorepoExampleLockfile(baseFs: NodeFileSystem): NodeFileSystem {
  const lockEdges = loadLockEdges(baseFs, REPO_ROOT).edges;
  const reactPkgDir = path.join(REPO_ROOT, 'packages', 'react');
  const settingsPkgDir = path.join(REPO_ROOT, 'packages', 'settings');
  const serverActionPkgDir = path.join(REPO_ROOT, 'packages', 'server-action');
  const reactEdges = lockEdges[reactPkgDir] ?? {};
  const settingsEdges = lockEdges[settingsPkgDir] ?? {};
  const reactDomDir = reactEdges['react-dom'];

  const resolvedTargets: Record<string, string | undefined> = {
    '@mosetta/react': reactPkgDir,
    '@mosetta/settings': settingsPkgDir,
    '@mosetta/server-action': serverActionPkgDir,
    'shop-ui-kit': SHOP_UI_KIT_DIR,
    react: reactEdges.react,
    'react-dom': reactDomDir,
    scheduler: (reactDomDir ? lockEdges[reactDomDir]?.scheduler : undefined) ?? reactEdges.scheduler,
    zod: settingsEdges.zod,
  };

  const dependencies: Record<string, string> = {};
  const packages: Record<string, Record<string, unknown>> = {
    '': { name: 'merch-shop-workspace', version: '1.0.0', dependencies },
    'shop-ui-kit': { name: 'shop-ui-kit', version: '1.0.0', dependencies },
    'merch-store': { name: 'merch-store', version: '1.0.0', dependencies },
  };

  for (const [name, targetDir] of Object.entries(resolvedTargets)) {
    if (!targetDir) continue;
    dependencies[name] = '*';
    packages[`node_modules/${name}`] = {
      link: true,
      resolved: path.relative(EXAMPLE_ROOT, targetDir).split(path.sep).join('/'),
    };
  }

  const virtualLockPath = path.resolve(EXAMPLE_ROOT, 'package-lock.json');
  const virtualLockJson = {
    name: 'merch-shop-workspace',
    version: '1.0.0',
    lockfileVersion: 3,
    packages,
  };
  const virtualLockText = `${JSON.stringify(virtualLockJson, null, 2)}\n`;

  const isVirtualLock = (filePath: string): boolean => path.resolve(filePath) === virtualLockPath;

  return new Proxy(baseFs, {
    get(target, prop, receiver) {
      if (prop === 'exists') {
        return (filePath: string) => (isVirtualLock(filePath) ? true : target.exists(filePath));
      }
      if (prop === 'readJson') {
        return (filePath: string) => (isVirtualLock(filePath) ? virtualLockJson : target.readJson(filePath));
      }
      if (prop === 'readFile') {
        return (filePath: string, encoding?: string | null) => {
          if (!isVirtualLock(filePath)) {
            return (target.readFile as (p: string, enc?: string | null) => string | Uint8Array)(filePath, encoding);
          }
          return encoding ? virtualLockText : new TextEncoder().encode(virtualLockText);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function collectFilesRecursively(baseDir: string, currentDir = baseDir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursively(baseDir, full));
    } else {
      out.push(path.relative(baseDir, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('examples/merch-shop flagship open-source showcase', () => {
  const baseFs = new NodeFileSystem();
  const exampleFs = withMonorepoExampleLockfile(baseFs);
  const frameworkDir = packageDirOf(baseFs, frameworkFileOf('@mosetta/build'));

  it('builds Palette 1 (shop-ui-kit) with all 3 tiles and emits the interactive showcase index.html', async () => {
    const engine = await createEsbuildEngine();
    const outDir = makeTempDir('mosetta-merch-shop-ui-');

    const built = await staticBuild(SHOP_UI_KIT_DIR, {
      outDir,
      fileSystem: exampleFs,
      engine,
      frameworkDir,
      quiet: true,
    });

    expect(built.showcase).toBe(true);
    expect(built.spa).toBe(false);

    const indexPath = path.join(outDir, 'public', 'index.json');
    expect(fs.existsSync(indexPath)).toBe(true);
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as { palettes: Record<string, { latest: string }> };
    expect(index.palettes['shop-ui-kit']?.latest).toBe('1.0.0');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(outDir, 'public', 'shop-ui-kit@1.0.0', 'manifest.json'), 'utf8'),
    ) as { entities: { id: string }[] };
    const ids = manifest.entities.map((entry) => entry.id);

    expect(ids).toContain('shop-ui-kit@1.0.0/shopHeader/component');
    expect(ids).toContain('shop-ui-kit@1.0.0/heroBanner/component');
    expect(ids).toContain('shop-ui-kit@1.0.0/featureStrip/component');

    const showcasePath = path.join(outDir, 'public', 'index.html');
    expect(fs.existsSync(showcasePath)).toBe(true);
    const showcaseHtml = fs.readFileSync(showcasePath, 'utf8');
    expect(showcaseHtml).toContain('<!doctype html>');
    expect(showcaseHtml).toContain('id="showcaseConfig"');
    expect(showcaseHtml).toContain('Copy Palette URL');
    expect(showcaseHtml).toContain('shop-ui-kit');
    expect(() => new vm.Script(extractInlineScript(showcaseHtml))).not.toThrow();
  });

  it('builds Palette 2 + Site (merch-store) in standard mode with both palettes, server actions, and 3 HTML pages', async () => {
    const engine = await createEsbuildEngine();
    const outDir = makeTempDir('mosetta-merch-store-std-');

    const built = await staticBuild(MERCH_STORE_DIR, {
      outDir,
      fileSystem: exampleFs,
      engine,
      frameworkDir,
      quiet: true,
    });

    expect(built.spa).toBe(false);
    expect(built.pages).toBe(3);
    expect(built.htmlCount).toBe(3);

    const publicIndex = JSON.parse(
      fs.readFileSync(path.join(outDir, 'public', 'index.json'), 'utf8'),
    ) as { palettes: Record<string, { latest: string }> };
    const publicIds = Object.entries(publicIndex.palettes).flatMap(([pkg, entry]) => {
      const m = JSON.parse(
        fs.readFileSync(path.join(outDir, 'public', `${pkg}@${entry.latest}`, 'manifest.json'), 'utf8'),
      ) as { entities: { id: string }[] };
      return m.entities.map((mod) => mod.id);
    });

    // Palette 1 (`shop-ui-kit`) tiles composed via `dependencies["shop-ui-kit"]`
    expect(publicIds).toContain('shop-ui-kit@1.0.0/shopHeader/component');
    expect(publicIds).toContain('shop-ui-kit@1.0.0/heroBanner/component');
    expect(publicIds).toContain('shop-ui-kit@1.0.0/featureStrip/component');

    // Palette 2 (`merch-store`) tiles
    expect(publicIds).toContain('merch-store@1.0.0/main/component');
    expect(publicIds).toContain('merch-store@1.0.0/main/script');
    expect(publicIds).toContain('merch-store@1.0.0/catalog/component');
    expect(publicIds).toContain('merch-store@1.0.0/cartCheckout/component');

    // Private SQLite server action monolith
    const privateIndexPath = path.join(outDir, 'private', 'index.json');
    expect(fs.existsSync(privateIndexPath)).toBe(true);
    const privateManifest = JSON.parse(
      fs.readFileSync(path.join(outDir, 'private', 'merch-store@1.0.0', 'manifest.json'), 'utf8'),
    ) as { entities: { id: string }[] };
    const privateIds = privateManifest.entities.map((entry) => entry.id);
    expect(privateIds).toContain('merch-store@1.0.0/cartCheckout/server');

    // 3 rendered HTML pages
    for (const [pageFile, expectedTitle] of [
      ['home.html', 'Mosetta Merch Store'],
      ['catalog.html', 'Catalog — Mosetta Merch Store'],
      ['checkout.html', 'Checkout — Mosetta Merch Store'],
    ] as const) {
      const pagePath = path.join(outDir, 'public', pageFile);
      expect(fs.existsSync(pagePath)).toBe(true);
      const html = fs.readFileSync(pagePath, 'utf8');
      expect(html).toContain(expectedTitle);
    }
  });

  it('builds merch-store in --spa mode without dist/private/, emitting mosetta-spa-v1 config and SPA shell index.html', async () => {
    const engine = await createEsbuildEngine();
    const outDir = makeTempDir('mosetta-merch-store-spa-');

    const built = await staticBuild(MERCH_STORE_DIR, {
      outDir,
      fileSystem: exampleFs,
      engine,
      frameworkDir,
      quiet: true,
      spa: true,
    });

    expect(built.spa).toBe(true);
    expect(built.showcase).toBe(false);
    expect(built.pages).toBe(3);

    // Client-only SPA omits dist/private/
    expect(fs.existsSync(path.join(outDir, 'private'))).toBe(false);

    const spaConfigPath = path.join(outDir, 'public', 'spa-config.json');
    expect(fs.existsSync(spaConfigPath)).toBe(true);
    const spaConfig = JSON.parse(fs.readFileSync(spaConfigPath, 'utf8')) as {
      format: string;
      pages: { name: string; pattern: string; title?: string }[];
    };
    expect(spaConfig.format).toBe(SPA_CONFIG_FORMAT);
    expect(spaConfig.pages.map((p) => p.pattern).sort()).toEqual(['/', '/catalog', '/checkout']);

    const spaIndexPath = path.join(outDir, 'public', 'index.html');
    expect(fs.existsSync(spaIndexPath)).toBe(true);
    const spaIndexHtml = fs.readFileSync(spaIndexPath, 'utf8');
    expect(spaIndexHtml).toContain('id="mosettaSpaConfig"');
    expect(spaIndexHtml).toContain(`"format":"${SPA_CONFIG_FORMAT}"`);
    expect(() => new vm.Script(extractInlineScript(spaIndexHtml))).not.toThrow();
  });

  it('packages merch-store pages and manifest into a valid mosetta-site-v1 .tar.gz archive and verifies round-trip parse', async () => {
    const pagesDir = path.join(MERCH_STORE_DIR, 'pages');
    const relPageFiles = collectFilesRecursively(pagesDir);
    expect(relPageFiles).toEqual([
      'catalog/page.json',
      'catalog/versions/1.json',
      'checkout/page.json',
      'checkout/versions/1.json',
      'home/page.json',
      'home/versions/1.json',
    ]);

    const contentEntries: ITarEntry[] = [];
    const manifestFiles: { path: string; bytes: number; sha256: string }[] = [];
    const pushContent = (archivePath: string, data: Uint8Array): void => {
      contentEntries.push({ name: archivePath, data });
      manifestFiles.push({
        path: archivePath,
        bytes: data.byteLength,
        sha256: sha256Hex(data),
      });
    };

    const configBytes = new Uint8Array(fs.readFileSync(path.join(MERCH_STORE_DIR, 'config.json')));
    pushContent('content/config.json', configBytes);

    for (const rel of relPageFiles) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(pagesDir, rel)));
      pushContent(`content/pages/${rel}`, bytes);
    }

    const manifest = {
      format: 'mosetta-site-v1' as const,
      exportedAt: '2026-01-01T00:00:00.000Z',
      projectId: 'prj_merch_store',
      subdomain: 'merch-store',
      namespace: 'merch-store',
      palettes: ['shop-ui-kit', 'merch-store'],
      hasAppDatabase: false,
      files: manifestFiles,
    };

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const archiveBytes = await gzip(writeTar([
      { name: 'manifest.json', data: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
      ...contentEntries,
    ]));

    // Round-trip: gunzip -> parseTar -> validate manifest, SHA-256 checksums, and all 3 page patterns
    const restoredEntries = parseTar(await gunzip(archiveBytes));
    const byName = new Map<string, Uint8Array>(restoredEntries.map((entry) => [entry.name, entry.data]));

    const manifestBytes = byName.get('manifest.json');
    expect(manifestBytes).toBeDefined();
    const parsedManifest = JSON.parse(decoder.decode(manifestBytes)) as typeof manifest;
    expect(parsedManifest.format).toBe('mosetta-site-v1');
    expect(parsedManifest.palettes).toEqual(['shop-ui-kit', 'merch-store']);
    expect(parsedManifest.files).toHaveLength(7);

    for (const record of parsedManifest.files) {
      const restored = byName.get(record.path);
      expect(restored).toBeDefined();
      expect(restored!.byteLength).toBe(record.bytes);
      expect(sha256Hex(restored!)).toBe(record.sha256);
    }

    const restoredPatterns = ['home', 'catalog', 'checkout'].map((pageName) => {
      const pageBytes = byName.get(`content/pages/${pageName}/versions/1.json`);
      expect(pageBytes).toBeDefined();
      const doc = JSON.parse(decoder.decode(pageBytes)) as {
        pattern: string;
        children: { reference: string }[];
      };
      return { pageName, pattern: doc.pattern, refs: doc.children.map((c) => c.reference) };
    });

    expect(restoredPatterns.map((p) => p.pattern)).toEqual(['/', '/catalog', '/checkout']);
    // Home page composes tiles from both palettes
    expect(restoredPatterns[0].refs).toEqual([
      'shop-ui-kit@1.0.0/shopHeader',
      'shop-ui-kit@1.0.0/heroBanner',
      'shop-ui-kit@1.0.0/featureStrip',
      'merch-store@1.0.0/catalog',
    ]);
  });
});
