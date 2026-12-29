import { path } from '../nodeApi.mjs';
import { probeFile, isDirectoryRequest } from '../probeFile.mjs';

const LOADER = { '.ts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.json': 'json' };

// INPUT sourcemaps are the last channel where the engine hit the disk BY ITSELF: on seeing
// `//# sourceMappingURL=index.js.map` in a loaded file, esbuild reads that file with its own FS
// and inlines the vendor's original sources into our map. On disk this works; in an isolate the
// engine has no FS — and the artifact map diverged between environments (for
// @pnpm/crypto.polyfill: 252 `sources` entries vs 240). So we pull the map THROUGH THE PORT and
// inline it; if it is missing, we strip the reference so the engine has nowhere to go. The
// environment stops influencing the bytes.
const MAP_URL_RE = /(?:\r?\n)?\/\/[#@][ \t]+sourceMappingURL=([^\s'"`]+)\s*$/;

const toBase64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

export function inlineInputSourcemap(fileSystem, file, contents, watched = null) {
  const hit = MAP_URL_RE.exec(contents);
  if (!hit) return contents;
  const url = hit[1];
  if (url.includes('*/') || url.startsWith('data:')) return contents; // already inline — nowhere for the engine to go
  const stripped = contents.slice(0, hit.index);
  try {
    // A map appearing or changing on disk invalidates its private sidecar.
    const mapFile = path.resolve(path.dirname(file), decodeURIComponent(url));
    watched?.add(mapFile);
    const map = fileSystem.readFile(mapFile);
    const bytes = typeof map === 'string' ? new TextEncoder().encode(map) : map;
    return `${stripped}\n//# sourceMappingURL=data:application/json;base64,${toBase64(bytes)}\n`;
  } catch {
    return stripped; // map missing (or unreachable) — drop the reference: no divergence allowed
  }
}

/**
 * Resolver and loader of private monoliths ON TOP OF THE PORT (esbuild half).
 *
 * The client path is built by rollup, monoliths by esbuild, and that is no accident: their
 * output contracts differ (System with external dependencies vs a self-contained ESM). But the
 * seam is the same in both engines — `onResolve`/`onLoad`, so the technique is the same too:
 * esbuild stops hitting the disk with its own resolver, all I/O goes through the port.
 *
 * Resolution starts from `args.resolveDir` — esbuild itself puts the importer's directory there,
 * and for `stdin` the configured `resolveDir`. Our own `dirname(importer)` does not work here:
 * for stdin the importer is `<stdin>`, not a path.
 */

// esbuild picks the `exports` branch by the KIND of import: `import` yields the ESM branch,
// `require()` the CJS one. For a dual package these are DIFFERENT files (zod: index.js vs
// index.cjs), so the import/require axis cannot be a policy constant — it depends on each
// individual reference.
const REQUIRE_KINDS = new Set(['require-call', 'require-resolve']);

// Native esbuild can fall back to paths on disk. A virtual checkout needs
// the same fallback through its file port. Exact aliases beat wildcards,
// then the longest matching prefix wins.
function aliasTargets(options, id) {
  const paths = options?.paths ?? {};
  const base = options?.baseUrl;
  let targets;
  if (Object.hasOwn(paths, id)) {
    targets = paths[id];
  } else {
    let longest = -1;
    for (const [pattern, values] of Object.entries(paths)) {
      const i = pattern.indexOf('*');
      if (i <= longest || id.length < pattern.length - 1) continue;
      const suffix = pattern.slice(i + 1);
      if (!id.startsWith(pattern.slice(0, i)) || !id.endsWith(suffix)) continue;
      const match = id.slice(i, id.length - suffix.length);
      targets = values.map((value) => value.replace('*', () => match));
      longest = i;
    }
  }
  return [...(targets ?? []), ...(base ? [path.resolve(base, id)] : [])];
}

export function portResolveEsbuild(fileSystem, resolver, baseDir, conditions, watched = null, paths = null) {
  const conditionsFor = (kind) => (REQUIRE_KINDS.has(kind)
    ? conditions.map((c) => (c === 'import' ? 'require' : c))
    : conditions);

  // symlinks are dereferenced — as both esbuild and rollup do by default; otherwise one
  // workspace file would enter the bundle twice under different ids
  const canonical = (file) => {
    try {
      return fileSystem.realPath(file);
    } catch {
      return file;
    }
  };
  // resolution also feeds the list: some files are taken over for loading by `monolithCompat`
  // (vendor patches), so we never see their `onLoad` — yet we must know them for invalidation
  const seen = (file) => (watched?.add(file), file);

  // esbuild only reads `package.json#sideEffects` for native resolution; plugin-resolved files
  // default to `sideEffects: true` unless the plugin forwards `sideEffects: false` explicitly.
  const packageSideEffects = new Map();
  const resolveSideEffects = (file) => {
    let dir = path.dirname(file);
    const visited = [];
    while (true) {
      if (packageSideEffects.has(dir)) {
        const value = packageSideEffects.get(dir);
        for (const v of visited) packageSideEffects.set(v, value);
        return value;
      }
      visited.push(dir);
      const pkgPath = path.join(dir, 'package.json');
      watched?.add(pkgPath);
      if (fileSystem.exists(pkgPath)) {
        let value;
        try {
          const pkg = JSON.parse(fileSystem.readFile(pkgPath, 'utf8'));
          if (pkg && pkg.sideEffects === false) value = false;
        } catch {
          // fallback: unreadable package.json keeps esbuild default sideEffects
        }
        for (const v of visited) packageSideEffects.set(v, value);
        return value;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        for (const v of visited) packageSideEffects.set(v, undefined);
        return undefined;
      }
      dir = parent;
    }
  };
  // esbuild prints file names even in JS comments and CommonJS keys. Give
  // framework files outside the app a stable identity inside this bundle.
  // Keep the full relative path, including pnpm's version and peer folders.
  const anchor = paths && baseDir
    ? (baseDir.match(/^(.*?[\\/])node_modules[\\/]/) ?? baseDir.match(/^(.*[\\/])packages[\\/][^\\/]+$/))?.[1]
    : null;
  let app = null;
  const resolved = (file) => {
    const target = seen(canonical(file));
    const item = resolveSideEffects(target) === false ? { path: target, sideEffects: false } : { path: target };
    if (!app || target.startsWith(app) || !target.startsWith(anchor)) return item;
    const label = target.slice(anchor.length).split(path.sep).join('/');
    if (!label.startsWith('packages/') && !label.startsWith('node_modules/')) return item;
    paths.set('mosetta-workspace:' + label, target);
    return { ...item, path: label, namespace: 'mosetta-workspace' };
  };

  return {
    name: 'mosetta-port-resolve-esbuild',
    setup(build) {
      if (anchor && build.initialOptions.absWorkingDir) app = canonical(build.initialOptions.absWorkingDir) + path.sep;
      build.onResolve({ filter: /.*/ }, (args) => {
        const fromDir = args.resolveDir
          || (args.importer && path.isAbsolute(args.importer) ? path.dirname(args.importer) : baseDir);
        if (path.isAbsolute(args.path) || args.path.startsWith('.')) {
          const found = probeFile(fileSystem, path.resolve(fromDir, args.path),
            { directoryOnly: isDirectoryRequest(args.path), watched });
          return found ? resolved(found) : null;
        }
        try {
          return resolved(resolver.resolve(args.path, fromDir, conditionsFor(args.kind)));
        } catch (err) {
          const options = build.initialOptions?.tsconfigRaw?.compilerOptions;
          if (options && err?.code !== 'DEV_DEPENDENCY') {
            for (const target of aliasTargets(options, args.path)) {
              if (!path.isAbsolute(target)) continue;
              const file = probeFile(fileSystem, target, { watched });
              if (file) return resolved(file);
            }
          }
          return null;
        }
      });

      // esbuild has no `bundle.watchFiles` — only the one who reads the graph knows its
      // composition, i.e. us; the list is needed outside for mtime invalidation and dev-server
      // watching
      build.onLoad({ filter: /.*/ }, (args) => {
        const file = paths?.get(args.namespace + ':' + args.path) ?? args.path;
        watched?.add(file);
        return {
          contents: inlineInputSourcemap(fileSystem, file, fileSystem.readFile(file, 'utf8'), watched),
          loader: LOADER[path.extname(file)] ?? 'js',
          resolveDir: path.dirname(file),
        };
      });
    },
  };
}
