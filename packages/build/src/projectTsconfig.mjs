import { parse } from 'acorn';
import { path } from './nodeApi.mjs';
import { packageDirOf } from './packageMeta.mjs';

// tsconfig uses JSON with comments and trailing commas. Tokenize only to
// locate those ranges, then let JSON.parse validate the data. No evaluation.
function readConfig(fileSystem, file) {
  const text = fileSystem.readFile(file, 'utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch {
    const wrapped = '(' + text + '\n)';
    const chars = wrapped.split('');
    parse(wrapped, {
      ecmaVersion: 'latest',
      onComment: (_block, _text, start, end) => chars.fill(' ', start, end),
      onTrailingComma: (pos) => { chars[pos] = ' '; },
    });
    return JSON.parse(chars.slice(1, -1).join(''));
  }
}

function resolveParent({ fileSystem, resolver, watched }, dir, id) {
  if (!id.startsWith('.') && !path.isAbsolute(id)) {
    try {
      // Config-only packages may have a tsconfig.json and no JS entry.
      if (/^(?:@[^/]+\/)?[^/]+$/.test(id)) {
        const pkg = resolver.packageDirFor?.(id, dir);
        if (pkg) {
          const config = path.join(pkg, 'tsconfig.json');
          watched?.add(config);
          if (fileSystem.exists(config)) return config;
        }
      }
      const file = resolver.resolve(id, dir);
      return file.endsWith('.json') ? file : null;
    } catch {
      // Optional package configs are sometimes absent from production archives.
      return null;
    }
  }
  const target = path.resolve(dir, id);
  for (const file of [target, target + '.json', path.join(target, 'tsconfig.json')]) {
    watched?.add(file);
    if (fileSystem.exists(file) && !fileSystem.isDirectory(file)) return file;
  }
  return null;
}

// Keep one graph per entry and bound both nested and branching extends chains.
function optionsOf(env, file) {
  if (env.visited.has(file)) {
    const prior = env.visited.get(file);
    if (!prior) throw new Error('Circular TypeScript configuration');
    return prior;
  }
  if (env.visited.size >= 32) throw new Error('Too many inherited TypeScript configurations');
  env.visited.set(file, null);
  env.watched?.add(file);
  const data = readConfig(env.fileSystem, file);
  const dir = path.dirname(file);
  const parents = Array.isArray(data.extends) ? data.extends : [data.extends];
  let options = {};
  for (const id of parents) {
    if (typeof id !== 'string' || !id) continue;
    const parent = resolveParent(env, dir, id);
    if (parent) options = { ...options, ...optionsOf(env, parent) };
  }
  options = { ...options, ...data.compilerOptions };
  if (typeof data.compilerOptions?.baseUrl === 'string') {
    options.baseUrl = configPath(env, dir, data.compilerOptions.baseUrl);
  }
  if (data.compilerOptions?.paths) {
    env.pathRoots.set(data.compilerOptions.paths, dir);
  }
  env.visited.set(file, options);
  return options;
}

// Inherited relative paths belong to the declaring file. The explicit
// configDir placeholder, however, refers to the project extending it.
function configPath(env, dir, value) {
  const marker = '${configDir}';
  if (value === marker) return env.dir;
  if (value.startsWith(marker + '/')) return path.resolve(env.dir, value.slice(marker.length + 1));
  return path.resolve(dir, value);
}

function compilerOptions(fileSystem, resolver, watched, file, dir) {
  const env = { fileSystem, resolver, watched, dir, visited: new Map(), pathRoots: new Map() };
  const options = optionsOf(env, file);
  if (options.paths) {
    const base = options.baseUrl ?? env.pathRoots.get(options.paths);
    options.paths = Object.fromEntries(Object.entries(options.paths).map(([key, paths]) =>
      [key, paths.map((p) => configPath(env, base, p))]));
  }
  return options;
}

// Native esbuild and esbuild-wasm must consume the same input. Never let a
// virtual checkout accidentally discover an unrelated host configuration.
export function projectTsconfig(fileSystem, root, entry, watched, resolver) {
  if (!root) return { tsconfigRaw: {} };
  const relative = path.relative(root, entry);
  let dir = path.dirname(entry);
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    root = packageDirOf(fileSystem, entry) ?? dir;
  } else {
    // Installed palettes own their configuration even when nested in the
    // consumer's checkout. Explicit extends still resolves from its author.
    const parts = relative.split(path.sep);
    const modules = parts.lastIndexOf('node_modules');
    if (modules >= 0) {
      const end = modules + (parts[modules + 1]?.startsWith('@') ? 3 : 2);
      root = end < parts.length ? path.join(root, ...parts.slice(0, end)) : dir;
    }
  }
  for (;;) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const file = path.join(dir, name);
      watched?.add(file);
      if (!fileSystem.exists(file)) continue;
      return { tsconfigRaw: { compilerOptions: compilerOptions(fileSystem, resolver, watched, file, dir) } };
    }
    const parent = path.dirname(dir);
    if (path.relative(root, dir) === '' || dir === parent) break;
    dir = parent;
  }
  return { tsconfigRaw: {} };
}
