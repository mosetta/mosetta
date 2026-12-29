import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { buildSsrModule } from '../../build/src/buildServer.mjs';
import { MemoryFileSystem } from '../../build/src/memoryFileSystem.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';

async function buildPage(root: string, fileSystem: NodeFileSystem | MemoryFileSystem, sourceBase = root) {
  const resolver = new PackagesResolver({ fileSystem, catalog: { edges: {}, framework: {} } });
  return buildSsrModule(fileSystem, {
    file: path.join(root, 'page.component.tsx'), name: 'page', packageDir: root, namespace: 'demo', version: '1.0.0',
  }, {
    sourceBase, frameworkDir: root, engine: await createEsbuildEngine(), resolver, mode: 'production',
  });
}

it('uses the supplied filesystem for inherited TypeScript options and mapped JS imports', async () => {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'ssr-config-'));
  const mem = new MemoryFileSystem();
  const virtual = path.join(path.parse(disk).root, 'virtual', 'project');
  try {
    const files = {
      'tsconfig.json': '{"extends": "./base", "compilerOptions": {"experimentalDecorators": true,},}',
      'base.json': '{ /* comment */ "compilerOptions": { "useDefineForClassFields": false } }',
      'page.ssr.tsx': 'import { Box } from \'./box.js\'; export default { render() { return new Box().value; } };',
      'box.ts': 'function mark() {} @mark export class Box { value = \'https://example.test\'; }',
    };
    for (const [name, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(disk, name), body);
      mem.set(path.join(virtual, name), new TextEncoder().encode(body));
    }
    const a = await buildPage(disk, new NodeFileSystem());
    const b = await buildPage(virtual, mem);
    expect(b.jsCode).toBe(a.jsCode);
    expect(b.map).toBe(a.map);
    expect(b.watchFiles).toContain(path.join(virtual, 'box.ts'));
    expect(b.watchFiles).toContain(path.join(virtual, 'base.json'));
    mem.set(path.join(virtual, 'base.json'), new TextEncoder().encode('{"compilerOptions":{"useDefineForClassFields":true}}'));
    expect((await buildPage(virtual, mem)).jsCode).not.toBe(b.jsCode);
  } finally {
    fs.rmSync(disk, { recursive: true, force: true });
  }
});

it('rejects cycles and keeps the order of inherited config files', async () => {
  const root = '/virtual/project';
  const fileSystem = new MemoryFileSystem();
  const write = (name: string, data: string) => fileSystem.set(path.join(root, name), new TextEncoder().encode(data));
  write('page.ssr.tsx', 'export default class Box { value = 42; }');
  write('tsconfig.json', '{"extends":"./base.json"}');
  write('base.json', '{"extends":"./tsconfig.json"}');
  await expect(buildPage(root, fileSystem)).rejects.toThrow('Circular TypeScript configuration');
  write('base.json', '{"compilerOptions":{"useDefineForClassFields":false}}');
  write('other.json', '{"compilerOptions":{"useDefineForClassFields":true}}');
  write('tsconfig.json', '{"extends":["./base.json","./other.json"]}');
  const first = await buildPage(root, fileSystem);
  write('tsconfig.json', '{"extends":["./other.json","./base.json"]}');
  const second = await buildPage(root, fileSystem);
  expect(second.jsCode).not.toBe(first.jsCode);
});

it('tracks a vendor map with CRLF and package tree shaking metadata in the virtual graph', async () => {
  const fileSystem = new MemoryFileSystem();
  const root = '/virtual/project';
  const write = (file: string, content: string) => fileSystem.set(path.join(root, file), new TextEncoder().encode(content));
  write('page.ssr.tsx', 'import "./vendor/effect"; export { value as default } from "./vendor/mod";');
  write('vendor/package.json', '{"sideEffects":true}');
  write('vendor/effect.ts', 'globalThis.sideEffect = true;');
  write('vendor/mod.js', 'export const value = 42;\r\n//# sourceMappingURL=mod.js.map\r\n');
  const missing = await buildPage(root, fileSystem);
  expect(missing.watchFiles).toContain(path.join(root, 'vendor/mod.js.map'));
  expect(missing.watchFiles).toContain(path.join(root, 'vendor/package.json'));
  expect(missing.jsCode).toContain('sideEffect');
  write('vendor/mod.js.map', JSON.stringify({
    version: 3, sources: ['original.ts'], sourcesContent: ['export const value: number = 42;'], names: [], mappings: 'AAAA',
  }));
  const present = await buildPage(root, fileSystem);
  expect(present.jsCode).toBe(missing.jsCode);
  expect(present.map).toContain('original.ts');
  expect(present.map).not.toBe(missing.map);
  write('vendor/package.json', '{"sideEffects":false}');
  expect((await buildPage(root, fileSystem)).jsCode).not.toContain('sideEffect');
});

it('preserves block comments that contain examples of source map directives', async () => {
  const fileSystem = new MemoryFileSystem();
  const root = '/virtual/project';
  fileSystem.set(path.join(root, 'page.ssr.tsx'), new TextEncoder().encode(
    'export default 42; /* note\n//# sourceMappingURL=missing.js.map*/',
  ));
  const result = await buildPage(root, fileSystem);
  expect(result.jsCode).toContain('42');
  expect(result.watchFiles.join(' ')).not.toContain('missing.js.map');
});

it('resolves paths relative to the declaring config and expands configDir for the inheriting project', async () => {
  const fs = new MemoryFileSystem();
  const root = '/virtual/app';
  const write = (name: string, body: string) => fs.set(path.join(root, name), new TextEncoder().encode(body));
  write('page.ssr.tsx', 'import { x } from "@/label"; export default x;');
  write('tsconfig.json', '{"extends":"./config/base"}');
  write('config/base.json', '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}');
  write('config/src/label.ts', 'export const x = "from-config"');
  write('src/label.ts', 'export const x = "from-app"');
  expect((await buildPage(root, fs)).jsCode).toContain('from-config');
  // TypeScript substitutes the literal placeholder while resolving extends.
  const configDir = '$' + '{configDir}';
  write('config/base.json', JSON.stringify({ compilerOptions: { baseUrl: configDir, paths: { '@/*': ['src/*'] } } }));
  expect((await buildPage(root, fs)).jsCode).toContain('from-app');
});

it('uses the external palette config for an entry in another package', async () => {
  const fs = new MemoryFileSystem();
  const root = '/virtual/palette';
  const write = (name: string, body: string) => fs.set(path.join(root, name), new TextEncoder().encode(body));
  write('package.json', '{"name":"palette"}');
  write('tsconfig.json', '{"compilerOptions":{"experimentalDecorators":true}}');
  write('page.ssr.tsx', 'function tag() {} export default class Box { constructor(@tag name: string) {} }');
  const resolver = new PackagesResolver({ fileSystem: fs, catalog: { edges: {}, framework: {} } });
  const result = await buildSsrModule(fs, {
    file: root + '/page.component.tsx', name: 'page', packageDir: root, namespace: 'demo', version: '1.0.0',
  }, {
    sourceBase: '/virtual/app', frameworkDir: root, engine: await createEsbuildEngine(), resolver, mode: 'production',
  });
  expect(result.watchFiles).toContain(path.join(root, 'tsconfig.json'));
});

it.each(['node_modules/palette', 'node_modules/@team/palette', 'node_modules/.pnpm/pkg/node_modules/@team/palette'])(
  'isolates SSR configuration of %s from the consuming app',
  async (location) => {
    const root = '/virtual/shop';
    const packageDir = path.join(root, location);
    const fsPort = new MemoryFileSystem();
    const write = (dir: string, name: string, text: string) => fsPort.set(path.join(dir, name), new TextEncoder().encode(text));
    const compile = () => buildPage(packageDir, fsPort, root);
    write(root, 'package.json', '{}');
    write(packageDir, 'package.json', '{}');
    write(packageDir, 'page.ssr.tsx', 'export default class Box { value = 42; }');
    const initial = await compile();
    write(root, 'tsconfig.json', '{"compilerOptions":{"useDefineForClassFields":false}}');
    const consumer = await compile();
    expect(consumer.jsCode).toBe(initial.jsCode);
    expect(consumer.watchFiles).not.toContain(path.join(root, 'tsconfig.json'));
    expect(consumer.watchFiles).toContain(path.join(packageDir, 'tsconfig.json'));
    write(packageDir, 'tsconfig.json', '{"extends":"./base"}');
    write(packageDir, 'base.json', '{"compilerOptions":{"useDefineForClassFields":false}}');
    const configured = await compile();
    expect(configured.jsCode).not.toBe(initial.jsCode);
    expect(configured.watchFiles).toContain(path.join(packageDir, 'base.json'));
  },
);

it('keeps external SSR imports, watched files and source labels bound to their real origins', async () => {
  const fsPort = new MemoryFileSystem();
  const palette = '/checkout/packages/palette';
  const vendor = '/checkout/node_modules/dep';
  const write = (file: string, text: string) => fsPort.set(file, new TextEncoder().encode(text));
  write(palette + '/package.json', '{"name":"palette"}');
  write(palette + '/page.ssr.tsx', 'import value from "dep"; export default value;');
  write(vendor + '/package.json', '{"name":"dep","main":"index.js"}');
  write(vendor + '/index.js', 'module.exports = "before";');
  const resolver = new PackagesResolver({
    fileSystem: fsPort, catalog: { edges: { [palette]: { dep: vendor } }, framework: {} },
  });
  const engine = await createEsbuildEngine();
  const compile = (sourceBase: string) => buildSsrModule(fsPort, {
    file: palette + '/page.component.tsx', name: 'page', packageDir: palette, namespace: 'demo', version: '1.0.0',
  }, { sourceBase, frameworkDir: '/checkout/packages/build', engine, resolver, mode: 'development' });
  const a = await compile('/sites/app');
  const b = await compile('/sites/deeper/other');
  expect(a.jsCode).toBe(b.jsCode);
  expect(a.jsCode).toContain('before');
  expect(a.jsCode).not.toContain('/checkout/');
  expect(a.map).toBe(b.map);
  expect(JSON.parse(a.map).sources).toEqual(expect.arrayContaining(['packages/palette/page.ssr.tsx', 'node_modules/dep/index.js']));
  expect(a.directImports).toContain('dep');
  expect(a.watchFiles).toContain(vendor + '/index.js');
  write(vendor + '/index.js', 'module.exports = "after";');
  expect((await compile('/sites/app')).jsCode).toContain('after');
});
