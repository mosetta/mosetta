import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { processCss } from '../../build/src/css.mjs';
import { MemoryFileSystem } from '../../build/src/memoryFileSystem.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';

const map = JSON.stringify({
  version: 3, file: 'ui.css', names: [], mappings: 'AAAA',
  sources: ['ui.scss'], sourcesContent: ['.private-source { color: blue }'],
});

it('ignores CSS maps outside the file port and removes only map directives', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-css-maps-'));
  try {
    const fileSystem = new MemoryFileSystem();
    const engine = await createEsbuildEngine();
    const first = path.join(tmp, 'plain');
    const second = path.join(tmp, 'nested', 'vendor');
    // Same virtual files. Only one real directory has an adjacent map.
    fs.mkdirSync(second, { recursive: true });
    fs.writeFileSync(path.join(second, 'ui.css.map'), map);
    const compile = async (root: string, annotation: string, mode: string, scopeClass: string | null) => {
      const file = path.join(root, 'ui.css');
      const input = [
        '/*! preserve license */',
        '.icon { background: url("./dot.png"); color: red }',
        '.icon::after { content: "/*# sourceMappingURL=literal */" }',
        '.icon { color: blue }',
        ...(annotation ? [annotation] : []),
      ].join('\n');
      fileSystem.set(file, new TextEncoder().encode(input));
      fileSystem.set(path.join(root, 'dot.png'), new Uint8Array([1, 2, 3]));
      const { css, assets } = await processCss({ fileSystem, cssFiles: [file], engine, mode, scopeClass });
      const names = [...assets.keys()];
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^dot_[a-f0-9]{8}\.png$/);
      expect(assets.get(names[0])).toBe(path.join(root, 'dot.png'));
      expect(css).toContain(names[0]);
      expect(css).toContain('sourceMappingURL=literal');
      expect(css).toContain('preserve license');
      expect(css.match(/sourceMappingURL/g)).toHaveLength(1);
      expect(css.includes('.scope .icon')).toBe(Boolean(scopeClass));
      return css;
    };
    for (const mode of ['development', 'production']) {
      for (const scope of [null, 'scope']) {
        const expected = await compile(first, '', mode, scope);
        for (const annotation of [
          '/*# sourceMappingURL=ui.css.map */',
          '/*@ sourceMappingURL=legacy.css.map */',
          '/*# sourceMappingURL=data:application/json;base64,' + Buffer.from(map).toString('base64') + ' */',
          '/*# sourceMappingURL=data:application/json;base64,broken */',
        ]) {
          expect(await compile(first, annotation, mode, scope)).toBe(expected);
          expect(await compile(second, annotation, mode, scope)).toBe(expected);
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
