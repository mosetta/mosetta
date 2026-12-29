import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { buildModule } from '../../build/src/buildModules.mjs';
import { MemoryFileSystem } from '../../build/src/memoryFileSystem.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';

interface PluginApi {
  onLoad(options: { filter: RegExp }, callback: () => Promise<void>): void;
}

it('emits local and dependency styles in import order despite asynchronous resolution', async () => {
  const fs = new MemoryFileSystem();
  const root = path.resolve('/virtual/ui');
  const put = (name: string, body: string) => fs.set(path.join(root, name), new TextEncoder().encode(body));
  put('package.json', '{"name":"example"}');
  put('vendor/package.json', '{"name":"vendor","version":"1.0.0"}');
  put('z.ts', 'import "./z.css"; import "./vendor/z.css";');
  put('a.ts', 'import "./a.css"; import "./vendor/a.css";');
  put('z.css', '.same { color: red }');
  put('a.css', '.same { color: blue }');
  for (const name of ['z', 'a']) put('vendor/' + name + '.css', '.shared { display: block }');
  const engine = await createEsbuildEngine();
  const resolver = new PackagesResolver({ fileSystem: fs, catalog: { edges: {}, framework: {} } });
  const compile = async (slow: RegExp) => {
    const options = {
      sourceBase: root, resolver, mode: 'production',
      engine: {
        ...engine,
        bundle: (options: { plugins: unknown[] }) => engine.bundle({
          ...options,
          plugins: [{
            name: 'reorder-loads',
            setup(api: PluginApi) {
              api.onLoad({ filter: slow }, () => delay(25));
            },
          }, ...options.plugins],
        }),
      },
    };
    return buildModule(fs, {
      file: path.join(root, 'page.component.ts'), name: 'page', namespace: 'demo', type: 'component', version: '1.0.0',
    }, options);
  };
  put('page.component.ts', 'import "./z"; import "./a"; export default 1;');
  const a = await compile(/a\.ts$/);
  const b = await compile(/z\.ts$/);
  expect(a.css).toBe(b.css);
  expect(a.jsCode).toBe(b.jsCode);
  expect(a.map).toBe(b.map);
  expect(a.sharedCss).toEqual(b.sharedCss);
  expect(a.sharedCss.map(({ specifier }: { specifier: string }) => specifier)).toEqual(['vendor/z.css', 'vendor/a.css']);
  put('page.component.ts', 'import "./a"; import "./z"; export default 1;');
  const reversed = await compile(/a\.ts$/);
  expect(reversed.css).not.toBe(a.css);
  expect(reversed.sharedCss).toEqual([...a.sharedCss].reverse());
});

it('keeps distinct package versions of the same css specifier in a cyclic import graph', async () => {
  const fs = new MemoryFileSystem();
  const root = path.resolve('/virtual/ui');
  const put = (name: string, body: string) => fs.set(path.join(root, name), new TextEncoder().encode(body));
  put('package.json', '{"name":"example"}');
  put('page.component.ts', 'import "./b/main"; import "./a/main"; export default 1;');
  const edges: Record<string, Record<string, string>> = {};
  for (const name of ['a', 'b']) {
    const version = name === 'a' ? '1.0.0' : '2.0.0';
    const other = name === 'a' ? 'b' : 'a';
    put(name + '/package.json', JSON.stringify({ name }));
    put(name + '/main.ts', 'import "theme/button.css"; import "../' + other + '/main";');
    put(name + '/theme/package.json', JSON.stringify({ name: 'theme', version }));
    put(name + '/theme/button.css', '.button { display: block }');
    edges[path.join(root, name)] = { theme: path.join(root, name, 'theme') };
  }
  const options = {
    sourceBase: root, mode: 'production', engine: await createEsbuildEngine(),
    resolver: new PackagesResolver({ fileSystem: fs, catalog: { edges, framework: {} } }),
  };
  const result = await buildModule(fs, {
    file: path.join(root, 'page.component.ts'), name: 'page', namespace: 'demo', type: 'component', version: '1.0.0',
  }, options);
  expect(result.sharedCss.map(({ version }: { version: string }) => version)).toEqual(['2.0.0', '1.0.0']);
});
