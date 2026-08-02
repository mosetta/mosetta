// Named CJS exports are determined by STATIC parsing (cjs-module-lexer), not by
// executing the module. Tested on a FAKE port+resolver pair — sources live in memory, the disk
// is not involved at all: that is exactly what the file port bought us.
import { describe, expect, it } from 'vitest';
import { FileSystem } from '../../build/src/fileSystem.mjs';
import { cjsNamedExports } from '../../build/src/cjsExports.mjs';

// The function needs EXACTLY two capabilities — reading (the port) and resolution (the resolver).
// If it needed more, it would have to live inside one of the abstractions; it lives outside
// precisely because there are two and both are injected (the resolver is split from the port).
class MemoryFileSystem extends FileSystem {
  constructor(files) {
    super();
    this.files = files;
  }

  readFile(file) {
    if (!(file in this.files)) throw new Error(`ENOENT ${file}`);
    return this.files[file];
  }
}

function bind(files) {
  return [
    new MemoryFileSystem(files),
    {
      resolve(specifier, fromDir) {
        const abs = specifier.startsWith('.')
          ? `${fromDir}/${specifier.replace(/^\.\//, '')}`
          : `/pkgs/${specifier}/index.js`;
        if (!(abs in files)) throw new Error(`Cannot find module '${specifier}' from ${fromDir}`);
        return abs;
      },
    },
  ];
}

describe('CJS named exports via static parsing', () => {
  it('flat CJS: named exports collected', async () => {
    // 1. Flat CJS: plain assignments into exports
    const [fileSystem, resolver] = bind({
      '/p/index.js': "'use strict';\nexports.alpha = 1;\nmodule.exports.beta = 2;\n",
    });
    const names = await cjsNamedExports(fileSystem, resolver, '/p/index.js', '/p');
    expect(names.sort(), 'both exports.* and module.exports.* visible').toEqual(['alpha', 'beta']);
  });

  it('re-export chain unfolded; __esModule is an interop marker, not an export', async () => {
    // 2. Re-export chain — the shape react and half of real npm live in: the entry itself exports
    // NOTHING, everything is in the target of `module.exports = require(...)`
    const [fileSystem, resolver] = bind({
      '/p/index.js': "module.exports = require('./cjs/react.production.js');\n",
      '/p/cjs/react.production.js': "'use strict';\n"
        + 'exports.createContext = function () {};\n'
        + 'exports.useState = function () {};\n'
        + "Object.defineProperty(exports, '__esModule', { value: true });\n",
    });
    const names = await cjsNamedExports(fileSystem, resolver, '/p/index.js', '/p');
    expect(names.sort(), 're-export unfolded, __esModule filtered out').toEqual(['createContext', 'useState']);
  });

  it('ESM entry yields null (no facade built)', async () => {
    // 3. ESM entry → null: rollup parses such a module natively, no facade needed
    const [fileSystem, resolver] = bind({ '/p/esm.js': 'export const a = 1;\nexport default 2;\n' });
    expect(await cjsNamedExports(fileSystem, resolver, '/p/esm.js', '/p'), 'ESM → null').toBe(null);
  });

  it('non-lexable extensions are filtered out before reading', async () => {
    // 4. Non-lexable extension → null, the file is not even read
    const [fileSystem, resolver] = bind({});
    expect(await cjsNamedExports(fileSystem, resolver, '/p/style.css', '/p'), '.css → null').toBe(null);
    expect(await cjsNamedExports(fileSystem, resolver, '/p/mod.mjs', '/p'), '.mjs → null').toBe(null);
  });

  it('unresolvable re-export degrades softly', async () => {
    // 5. An unresolvable re-export does not break the parse — it just adds no names
    const [fileSystem, resolver] = bind({
      '/p/index.js': "exports.own = 1;\nmodule.exports = require('./missing.js');\n",
    });
    const names = await cjsNamedExports(fileSystem, resolver, '/p/index.js', '/p');
    expect(names, 'own names survived').toEqual(['own']);
  });

  it('a re-export cycle terminates', async () => {
    // 6. A re-export cycle does not hang the traversal
    const [fileSystem, resolver] = bind({
      '/p/a.js': "exports.fromA = 1;\nmodule.exports = require('./b.js');\n",
      '/p/b.js': "exports.fromB = 1;\nmodule.exports = require('./a.js');\n",
    });
    const names = await cjsNamedExports(fileSystem, resolver, '/p/a.js', '/p');
    expect(names.sort(), 'cycle traversed once').toEqual(['fromA', 'fromB']);
  });
});
