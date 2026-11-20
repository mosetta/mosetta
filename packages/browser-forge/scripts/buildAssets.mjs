// Builds the static browser assets for `@mosetta/browser-forge` into an output folder:
//   worker.bundle.mjs       — @mosetta/build + @rollup/browser + esbuild-wasm JS + PackageStore + TS host
//   bindings_wasm_bg.wasm   — @rollup/browser WASM
//   esbuild.wasm            — esbuild-wasm WASM
//   typescript.esm.mjs      — TypeScript compiler/language-service ESM wrapper
//   ts-libs.tgz             — minimal ESNext + DOM lib.*.d.ts archive
//
// Usage: node packages/browser-forge/scripts/buildAssets.mjs [--out <dir>]
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PKG_ROOT, '../..');

const outArgIdx = process.argv.indexOf('--out');
const outDir = outArgIdx >= 0 && process.argv[outArgIdx + 1]
  ? path.resolve(process.argv[outArgIdx + 1])
  : path.join(PKG_ROOT, 'dist');

fs.mkdirSync(outDir, { recursive: true });

const reqRoot = createRequire(path.join(REPO_ROOT, 'package.json'));
const reqBuilder = createRequire(path.join(REPO_ROOT, 'apps/builder/package.json'));
const reqTests = createRequire(path.join(REPO_ROOT, 'packages/integration-tests/package.json'));

const esbuildNative = reqTests('esbuild');
const rollupDir = path.dirname(reqBuilder.resolve('@rollup/browser'));
const rollupEsmPath = path.join(rollupDir, 'es/rollup.browser.js');
const rollupWasmPath = path.join(rollupDir, 'bindings_wasm_bg.wasm');
const esbuildWasmDir = path.dirname(reqBuilder.resolve('esbuild-wasm/package.json'));
const esbuildWasmPath = path.join(esbuildWasmDir, 'esbuild.wasm');
const esbuildBrowserMinPath = path.join(esbuildWasmDir, 'esm/browser.min.js');
const tsJsPath = reqRoot.resolve('typescript');
const tsLibDir = path.dirname(tsJsPath);

const nodeApiTarget = path.join(REPO_ROOT, 'packages/build/src/nodeApi.mjs');
const nodeApiReplacement = path.join(PKG_ROOT, 'src/nodeApiBrowser.ts');

const shimPlugin = {
  name: 'mosetta-browser-forge-shims',
  setup(build) {
    build.onResolve({ filter: /nodeApi\.mjs$/ }, (args) => {
      const resolved = path.resolve(args.resolveDir, args.path);
      if (resolved === nodeApiTarget) return { path: nodeApiReplacement };
      return null;
    });
    build.onResolve({ filter: /^@rollup\/browser$/ }, () => ({ path: rollupEsmPath }));
    build.onResolve({ filter: /^esbuild-wasm\/esm\/browser\.min\.js$/ }, () => ({ path: esbuildBrowserMinPath }));
    build.onResolve({ filter: /^(node:)?(path|path\/posix|path\/win32)$/ }, () => ({ path: 'browser-shim:path', namespace: 'browser-shim' }));
    build.onResolve({ filter: /^graceful-fs$/ }, () => ({ path: 'browser-shim:fs', namespace: 'browser-shim' }));
    build.onResolve({ filter: /^(node:)?(fs|url|util|module|crypto|os|tty|picocolors|events|stream|string_decoder|assert|constants)$/ }, (args) => ({
      path: `browser-shim:${args.path.replace(/^node:/, '')}`,
      namespace: 'browser-shim',
    }));
    build.onLoad({ filter: /^browser-shim:/, namespace: 'browser-shim' }, (args) => {
      const name = args.path.slice('browser-shim:'.length);
      if (name === 'path' || name === 'path/posix' || name === 'path/win32') {
        return {
          contents: `import { path } from ${JSON.stringify(nodeApiReplacement)}; export default path; export const win32 = path; export const { sep, delimiter, normalize, resolve, join, isAbsolute, dirname, basename, extname, relative, parse, posix } = path;`,
          loader: 'ts',
          resolveDir: PKG_ROOT,
        };
      }
      if (name === 'crypto') {
        return {
          contents: `import { crypto } from ${JSON.stringify(nodeApiReplacement)}; export default crypto; export const { createHash, getHashes } = crypto;`,
          loader: 'ts',
          resolveDir: PKG_ROOT,
        };
      }
      if (name === 'module') {
        return {
          contents: `import { builtinModules } from ${JSON.stringify(nodeApiReplacement)}; export { builtinModules }; export const isBuiltin = (m) => builtinModules.includes(String(m).replace(/^node:/, '')); export const createRequire = () => () => { throw new Error('createRequire is unavailable in browser'); }; export default { builtinModules, isBuiltin, createRequire };`,
          loader: 'ts',
          resolveDir: PKG_ROOT,
        };
      }
      if (name === 'fs') {
        return {
          contents: `const nope = () => { throw new Error('fs is unavailable in browser'); }; module.exports = { existsSync: () => false, readFileSync: nope, statSync: nope, lstatSync: nope, readdirSync: () => [], realpathSync: (p) => p, promises: {} };`,
          loader: 'js',
        };
      }
      if (name === 'url') return { contents: `export const pathToFileURL = (p) => new URL('file://' + p); export const fileURLToPath = (u) => new URL(u).pathname; export default { pathToFileURL, fileURLToPath };`, loader: 'js' };
      if (name === 'util') return { contents: `export const inspect = (v) => String(v); export const deprecate = (fn) => fn; export const promisify = (fn) => (...a) => new Promise((r, j) => fn(...a, (e, v) => (e ? j(e) : r(v)))); export default { inspect, deprecate, promisify };`, loader: 'js' };
      if (name === 'os') return { contents: `export const platform = () => 'browser'; export const EOL = '\\n'; export default { platform, EOL };`, loader: 'js' };
      if (name === 'tty') return { contents: `export const isatty = () => false; export default { isatty };`, loader: 'js' };
      if (name === 'picocolors') return { contents: `const id = (s) => String(s); export default new Proxy({}, { get: () => id });`, loader: 'js' };
      if (name === 'events') return { contents: `export class EventEmitter { on(){return this} once(){return this} off(){return this} emit(){return false} removeListener(){return this} } export default EventEmitter;`, loader: 'js' };
      if (name === 'stream') return { contents: `export class Stream {} export class Readable extends Stream {} export class Writable extends Stream {} export class Duplex extends Stream {} export class Transform extends Stream {} export default { Stream, Readable, Writable, Duplex, Transform };`, loader: 'js' };
      if (name === 'string_decoder') return { contents: `export class StringDecoder { write(b){return new TextDecoder().decode(b)} end(){return ''} } export default { StringDecoder };`, loader: 'js' };
      if (name === 'assert') return { contents: `const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); }; assert.equal = (a, b) => assert(a == b); assert.strictEqual = (a, b) => assert(a === b); export default assert; export const equal = assert.equal; export const strictEqual = assert.strictEqual;`, loader: 'js' };
      return { contents: 'export default {};', loader: 'js' };
    });
  },
};

await esbuildNative.build({
  entryPoints: [path.join(PKG_ROOT, 'scripts/workerEntry.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  outfile: path.join(outDir, 'worker.bundle.mjs'),
  plugins: [shimPlugin],
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.platform': '"browser"',
    global: 'globalThis',
  },
  banner: {
    js: 'globalThis.process ??= { env: {}, cwd: () => "/", platform: "browser", versions: { node: "24.0.0" }, stdout: {}, stderr: {} };',
  },
});

fs.copyFileSync(rollupWasmPath, path.join(outDir, 'bindings_wasm_bg.wasm'));
fs.copyFileSync(esbuildWasmPath, path.join(outDir, 'esbuild.wasm'));

const tsRaw = fs.readFileSync(tsJsPath, 'utf8');
fs.writeFileSync(path.join(outDir, 'typescript.esm.mjs'), `const module = { exports: {} };\nconst exports = module.exports;\n${tsRaw}\nexport default module.exports;\n`);

const { writeTar, gzip } = await import(pathToFileURL(path.join(REPO_ROOT, 'packages/build/src/archive.mjs')).href);
const libFiles = fs.readdirSync(tsLibDir)
  .filter((f) => f.startsWith('lib.') && f.endsWith('.d.ts') && !f.includes('webworker') && !f.includes('scripthost'))
  .map((f) => ({ name: f, data: fs.readFileSync(path.join(tsLibDir, f)) }));
fs.writeFileSync(path.join(outDir, 'ts-libs.tgz'), await gzip(writeTar(libFiles)));

console.log(`@mosetta/browser-forge assets written to ${outDir}`);
