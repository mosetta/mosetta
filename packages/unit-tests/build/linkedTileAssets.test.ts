import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ArtifactCache } from '../../build/src/artifactCache.mjs';
import { build } from '../../build/src/build.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';

it('keeps linked tile assets and styles stable while watching the physical source', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-linked-')));
  try {
    const app = path.join(tmp, 'physical-app');
    const linkedRoot = path.join(tmp, 'aliases', 'app');
    const linkedTile = path.join(tmp, 'other');
    const tile = path.join(app, 'tiles/card');
    fs.mkdirSync(tile, { recursive: true });
    fs.mkdirSync(path.dirname(linkedRoot));
    fs.mkdirSync(path.join(linkedTile, 'tiles'), { recursive: true });
    fs.symlinkSync(app, linkedRoot, 'junction');
    fs.symlinkSync(tile, path.join(linkedTile, 'tiles/card'), 'junction');
    for (const root of [app, linkedTile]) {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
        name: 'asset-demo', version: '1.0.0', exports: { './card': './tiles/card/card.component.tsx' },
      }));
      fs.writeFileSync(path.join(root, 'runtime.js'), 'export const __asset = x => x;');
    }
    const logo = path.join(tile, 'logo.svg');
    fs.writeFileSync(logo, '<svg/>');
    fs.writeFileSync(path.join(tile, 'card.component.tsx'),
      'import logo from "./logo.svg"; import "./sibling.js"; import "./card.css"; export default () => logo;');
    fs.writeFileSync(path.join(tile, 'sibling.js'), 'import "./card.css";');
    fs.writeFileSync(path.join(tile, 'card.css'), '.card { color: red; }');
    const engine = await createEsbuildEngine();
    const fileSystem = new NodeFileSystem();
    const compile = async (root: string, mode: string, cache = new ArtifactCache(fileSystem)) => {
      const framework = { '@mosetta/runtime': path.join(root, 'runtime.js') };
      const resolver = new PackagesResolver({ fileSystem, catalog: { edges: {}, framework } });
      const snap = await build(root, {
        fileSystem, resolver, engine, frameworkDir: root, cache, mode, log: () => undefined,
      });
      return snap.fs;
    };
    const js = 'public/asset-demo@1.0.0/card/card.component.js';
    const map = 'private/asset-demo@1.0.0/card/card.component.js.map';
    const cache = new ArtifactCache(fileSystem);
    for (const mode of ['production', 'development']) {
      const original = await compile(app, mode);
      expect(original.get(map)).toContain('mosetta-asset:logo.svg');
      expect(original.get(map)).toContain('tiles/card/card.component.tsx');
      expect(original.get(js)).toMatch(/logo_[a-f0-9]{8}\.svg/);
      expect((await compile(linkedRoot, mode)).files).toEqual(original.files);
      expect((await compile(linkedTile, mode, mode === 'development' ? cache : undefined)).files).toEqual(original.files);
    }
    const before = await compile(linkedTile, 'development', cache);
    expect(cache.hits).toBeGreaterThan(0);
    fs.writeFileSync(logo, '<svg><path/></svg>');
    const changed = new Date(fs.statSync(logo).mtimeMs + 5000);
    fs.utimesSync(logo, changed, changed);
    const after = await compile(linkedTile, 'development', cache);
    expect(after.get(js)).not.toBe(before.get(js));
    expect(after.files).toEqual((await compile(app, 'development')).files);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
