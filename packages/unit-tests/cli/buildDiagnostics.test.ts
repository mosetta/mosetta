import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { frameworkDirOf, NodeFileSystem } from '../../build/src/node.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { staticBuild } from '../../cli/src/staticBuild.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOSETTA_BIN = path.resolve(HERE, '../../cli/bin/mosetta.mjs');
const ZOD_TIP = 'Tip: import { z } from \'@mosetta/settings\'';
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A project with a manifest and a lockfile and, by default, nothing a build could ship. */
function createBareProject(name: string): string {
  const dir = makeTempDir(`mosetta-${name}-`);
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name, version: '1.0.0', private: true, exports: {} }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: \'9.0\'\nimporters:\n  .:\n    dependencies: {}\n');
  return dir;
}

function addEntity(root: string, kind: 'pages' | 'prefabs', name: string, metaFile: string, document: Record<string, unknown>): void {
  const dir = path.join(root, kind, name);
  fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
  fs.writeFileSync(path.join(dir, metaFile), `${JSON.stringify({ scopeId: 'common', live: 1, versions: { 1: 'published' } }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'versions', '1.json'), `${JSON.stringify(document, null, 2)}\n`);
}

/** A project whose type gate runs: `typescript` resolves from its root, as in a scaffolded one. */
function createTypedProject(name: string, include: string[]): string {
  const root = makeTempDir(`mosetta-${name}-`);
  const typescriptDir = path.dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.symlinkSync(typescriptDir, path.join(root, 'node_modules', 'typescript'));
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({ name, version: '1.0.0', private: true }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, 'tsconfig.json'), `${JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, jsx: 'react-jsx', moduleResolution: 'bundler', module: 'ESNext', target: 'ESNext' },
    include,
  }, null, 2)}\n`);
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('mosetta build on a project with nothing of its own', () => {
  const fileSystem = new NodeFileSystem();
  const frameworkDir = frameworkDirOf(fileSystem);

  it('refuses with an instruction instead of a quiet exit 0 over an empty dist/', () => {
    const root = createBareProject('empty-project');
    const res = spawnSync(process.execPath, [MOSETTA_BIN, 'build', '--standalone', '--no-typecheck'], { cwd: root, encoding: 'utf8' });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('preflight [NOTHING_TO_BUILD]: nothing to build');
    expect(res.stdout).toContain('npx mosetta add tile <name> --server');
    expect(fs.existsSync(path.join(root, 'dist'))).toBe(false);
  });

  it('refuses through the same gate when it is asked for in code', async () => {
    const engine = await createEsbuildEngine();
    const root = createBareProject('no-exports');
    const outDir = makeTempDir('mosetta-out-no-exports-');
    await expect(staticBuild(root, { outDir, fileSystem, engine, frameworkDir, quiet: true }))
      .rejects.toThrow(/NOTHING_TO_BUILD[\s\S]*npm create mosetta@latest \. --yes/);
    expect(fs.existsSync(path.join(outDir, 'public'))).toBe(false);
  });

  it('still builds a project that brings only pages, or only prefabs', async () => {
    const engine = await createEsbuildEngine();
    const site = createBareProject('pages-only');
    addEntity(site, 'pages', 'home', 'page.json', {
      id: 'home', reference: 'acme-site@1.0.0/banner', pattern: '/', ssr: true, children: [],
    });
    const siteBuilt = await staticBuild(site, {
      outDir: makeTempDir('mosetta-out-pages-only-'), fileSystem, engine, frameworkDir, quiet: true, showcase: false,
    });
    expect(siteBuilt.pages).toBe(1);

    const library = createBareProject('prefabs-only');
    addEntity(library, 'prefabs', 'header', 'prefab.json', {
      id: 'header', reference: 'acme-kit@1.0.0/hero', pattern: '/__prefab__', children: [],
    });
    const libraryBuilt = await staticBuild(library, {
      outDir: makeTempDir('mosetta-out-prefabs-only-'), fileSystem, engine, frameworkDir, quiet: true, showcase: false,
    });
    expect(libraryBuilt.pages).toBe(0);
  });
});

describe('the type gate of mosetta build', () => {
  it('follows TS2307 on zod inside tiles/ with the line that imports z from the SDK, once', () => {
    const root = createTypedProject('zod-tip', ['tiles/**/*.ts', 'tiles/**/*.tsx']);
    const tile = path.join(root, 'tiles', 'card');
    fs.mkdirSync(tile, { recursive: true });
    fs.writeFileSync(path.join(tile, 'card.settings.ts'), 'import { z } from \'zod\';\n\nexport const settings = z.object({ title: z.string() });\n');
    fs.writeFileSync(path.join(tile, 'card.component.tsx'), 'import { z } from \'zod\';\n\nexport const schema = z.string();\n');

    const res = spawnSync(process.execPath, [MOSETTA_BIN, 'build', '--standalone'], { cwd: root, encoding: 'utf8' });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('tiles/card/card.settings.ts(1,19): error TS2307: Cannot find module \'zod\'');
    expect(res.stdout).toContain('tiles/card/card.component.tsx(1,19): error TS2307: Cannot find module \'zod\'');
    expect(res.stdout.split(ZOD_TIP)).toHaveLength(2);
    // right after the first such line, whatever file tsc names first
    expect(res.stdout).toMatch(/error TS2307: Cannot find module 'zod'[^\n]*\nTip: import \{ z \} from '@mosetta\/settings'[^\n]*\n/);
    expect(res.stdout).toContain('build: type errors above — nothing emitted');
  });

  it('leaves the same error outside tiles/ without the tip: other code may want a package of its own', () => {
    const root = createTypedProject('zod-outside', ['src/**/*.ts']);
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'schema.ts'), 'import { z } from \'zod\';\n\nexport const schema = z.string();\n');

    const res = spawnSync(process.execPath, [MOSETTA_BIN, 'build', '--standalone'], { cwd: root, encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('error TS2307: Cannot find module \'zod\'');
    expect(res.stdout).not.toContain(ZOD_TIP);
  });
});
