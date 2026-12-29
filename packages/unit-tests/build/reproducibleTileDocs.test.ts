import path from 'node:path';
import { expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { MemoryFileSystem } from '../../build/src/memoryFileSystem.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';

it('keeps tile documentation and prefab metadata independent of directory order', async () => {
  const engine = await createEsbuildEngine();
  const files = [
    ['card.component.tsx', '/** @doc Card */\nexport default 1;'],
    ['card.editor.tsx', '/** @topic Editor\n * Editor notes.\n */\nexport default 1;'],
    ['card.styles.css', '/** @topic Styling\n * CSS notes.\n */\n.card { color: red; }'],
  ] as const;
  const compile = async (root: string, reversed: boolean) => {
    const fileSystem = new MemoryFileSystem();
    const put = (name: string, value: string) => fileSystem.set(path.join(root, name), new TextEncoder().encode(value));
    put('package.json', JSON.stringify({
      name: 'doc-demo', version: '1.0.0', dependencies: { widgets: '1.0.0' },
      exports: { './card': './tiles/card/card.component.tsx' },
    }));
    for (const [file, contents] of reversed ? [...files].reverse() : files) put('tiles/card/' + file, contents);
    put('widgets/package.json', JSON.stringify({ name: 'widgets', version: '1.0.0', mosetta: {} }));
    for (const name of reversed ? ['footer', 'hero'] : ['hero', 'footer']) {
      put('widgets/prefabs/' + name + '/prefab.json', JSON.stringify({ type: 'component', live: 1 }));
      put('widgets/prefabs/' + name + '/versions/1.json', '{}');
    }
    const edges = { [root]: { widgets: path.join(root, 'widgets') } };
    const resolver = new PackagesResolver({ fileSystem, catalog: { edges, framework: {} } });
    const snap = await build(root, {
      fileSystem, resolver, engine, frameworkDir: root, mode: 'production', log: () => undefined,
    });
    return {
      doc: snap.fs.get('public/doc-demo@1.0.0/card/doc.md'),
      index: snap.fs.get('public/index.json'),
    };
  };
  const original = await compile(path.resolve('/a'), false);
  expect(original.index).toContain('widgets@1.0.0/footer/prefab');
  expect(original.index).toContain('widgets@1.0.0/hero/prefab');
  expect(original.doc).toMatch(/^# Card[\s\S]*## Editor[\s\S]*## Styling/);
  expect(await compile(path.resolve('/nested/b'), true)).toEqual(original);
});

it('uses code unit order for tile names in the manifest and palette docs across host locales', async () => {
  const root = path.resolve('/palette');
  const fileSystem = new MemoryFileSystem();
  const put = (name: string, value: string) => fileSystem.set(path.join(root, name), new TextEncoder().encode(value));
  put('package.json', JSON.stringify({
    name: 'order-demo', version: '1.0.0', exports: { './*': './tiles/*/*.component.tsx' },
  }));
  // Czech treats "ch" as a single letter after "h". Uppercase also distinguishes
  // binary order from English collation on machines that do not ship Czech ICU.
  for (const name of ['home', 'dog', 'Zebra', 'chess']) {
    put('tiles/' + name + '/' + name + '.component.tsx', '/** @doc ' + name + ' */\nexport default 1;');
  }
  const resolver = new PackagesResolver({ fileSystem, catalog: { edges: {}, framework: {} } });
  const snap = await build(root, {
    fileSystem, resolver, engine: await createEsbuildEngine(), frameworkDir: root, mode: 'production', log: () => undefined,
  });
  for (const key of ['manifest.json', 'doc.md']) {
    expect(snap.fs.get('public/order-demo@1.0.0/' + key), key).toMatch(/Zebra[\s\S]*chess[\s\S]*dog[\s\S]*home/);
  }
});
