// The hand-written path probing (`probeFile`) is the most delicate spot of the
// resolver, and the app byte-differential does NOT cover it: it only catches what that app
// executes. Here the resolver is tested AS a resolver — on synthetic layouts.
//
// The test is two-part, and the split is essential:
//   1) PARITY WITH NODE — the "file before directory" priority is checked against the real
//      `require.resolve`;
//   2) OUR POLICY — the extension order (`.mjs` → `.js` → `.ts` → `.tsx` → `.json`) is an
//      inherited build setting, not node behavior: `require.resolve` knows nothing of `.ts`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../cli/src/host/nodeFileSystem.mjs';
import { probeFile, isDirectoryRequest, PROBE_EXTENSIONS } from '../../build/src/probeFile.mjs';

const host = new NodeFileSystem();

describe('resolve parity (probeFile vs node)', () => {
  let root = '';
  let req = null;

  function write(relPath, body = 'module.exports = 1;\n') {
    const p = path.join(root, relPath);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  }

  function rel(p) {
    return p === null ? null : path.relative(root, p).split(path.sep).join('/');
  }

  beforeAll(() => {
    // realpath: on macOS /tmp is a symlink, and `require.resolve` returns the dereferenced path
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-resolve-')));
    write('package.json', '{"name":"parity-fixture"}\n');
    req = createRequire(path.join(root, 'x.js'));
  }, 120_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('matches node on synthetic layouts (incl. file/directory collision)', () => {
    // 1) parity with node: only extensions node itself understands
    const NODE_CASES = [
      // both a file and a directory with an index — node picks the FILE. This is exactly where the
      // bug lived: the old probing peeked into the directory first and silently steered the build
      // into index.js
      { name: 'file wins over directory', files: ['collide.js', 'collide/index.js'], request: './collide' },
      { name: 'directory with index only', files: ['dir/index.js'], request: './dir' },
      { name: 'file only', files: ['plain.js'], request: './plain' },
      { name: 'exact path with extension', files: ['exact.js'], request: './exact.js' },
      { name: 'json directory entry', files: ['jd/index.json'], request: './jd' },
      // a trailing slash DISABLES the file branch: `./thing/` must go to the directory even when
      // `thing.js` sits next to it (node: Module._findPath, trailingSlash branch)
      { name: 'trailing slash → directory only', files: ['ts/thing.js', 'ts/thing/index.js'], request: './ts/thing/' },
      // the directory has its own package.json: node reads `main` (tryPackage) BEFORE index.*
      { name: 'directory main wins over index', files: ['pk/package.json:{"main":"./lib/entry.js"}', 'pk/lib/entry.js', 'pk/index.js'], request: './pk' },
      { name: 'broken main → fallback to index', files: ['bad/package.json:{"main":"./nope.js"}', 'bad/index.js'], request: './bad' },
    ];

    for (const c of NODE_CASES) {
      const dir = `case-${NODE_CASES.indexOf(c)}`;
      for (const f of c.files) {
        const [rp, body] = f.split(/:(.+)/); // 'pk/package.json:{...}' → path + content
        write(path.join(dir, rp), body ?? undefined);
      }
      const request = c.request.replace('./', `./${dir}/`);
      const byNode = rel(req.resolve(request));
      const byPort = rel(probeFile(host, path.resolve(root, request),
        { directoryOnly: isDirectoryRequest(request) }));
      expect(byPort, `${c.name}: port "${byPort}", node "${byNode}"`).toBe(byNode);
    }
  });

  it('extension policy and graceful degradation (dir without index, not found)', () => {
    // 2) our policy: extension order and the not-found case
    const dir = 'policy';
    for (const e of PROBE_EXTENSIONS) write(path.join(dir, `multi${e}`));
    expect(rel(probeFile(host, path.resolve(root, dir, 'multi'))),
      'with multiple candidates the first extension of the list wins').toBe(`${dir}/multi${PROBE_EXTENSIONS[0]}`);

    write(path.join(dir, 'onlyts.ts'));
    expect(rel(probeFile(host, path.resolve(root, dir, 'onlyts'))),
      '.ts is found although require.resolve does not know it — build policy, not node').toBe(`${dir}/onlyts.ts`);

    fs.mkdirSync(path.join(root, dir, 'emptydir'), { recursive: true });
    expect(probeFile(host, path.resolve(root, dir, 'emptydir')),
      'a directory without index is not a module: null, not the directory path').toBe(null);

    expect(probeFile(host, path.resolve(root, dir, 'missing')), 'nothing found → null').toBe(null);
  });

  it('a directory with an extension in its name is not passed off as a file', () => {
    // 3) a directory is never reported as a file even on an exact name match
    const dir = 'dirnamed';
    fs.mkdirSync(path.join(root, dir, 'thing.js'), { recursive: true }); // a directory WITH an extension in its name
    write(path.join(dir, 'thing.js', 'index.js'));
    expect(rel(probeFile(host, path.resolve(root, dir, 'thing.js'))),
      'a directory with a dot in its name is not a file — descend into its index').toBe(`${dir}/thing.js/index.js`);
  });
});
