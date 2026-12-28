import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readThreeTierCatalogFromDir } from './threeTierFixture.mjs';

const execFileAsync = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const MOSETTA_ROOT = path.resolve(HERE, '..', '..', '..', '..');
export const WORKSPACE_ROOT = path.dirname(MOSETTA_ROOT);
export const MOSETTA_CLOUD_ROOT = path.join(WORKSPACE_ROOT, 'mosetta-cloud');
export const MOSETTA_DOCS_ROOT = path.join(WORKSPACE_ROOT, 'mosetta-docs');
export const HAS_CLOUD = fs.existsSync(path.join(MOSETTA_CLOUD_ROOT, 'package.json'));
export const HAS_DOCS = fs.existsSync(path.join(MOSETTA_DOCS_ROOT, 'AGENTS.md'));
export const MOSETTA_BIN = path.join(MOSETTA_ROOT, 'packages', 'cli', 'bin', 'mosetta.mjs');
export const CREATE_MOSETTA_BIN = path.join(MOSETTA_ROOT, 'packages', 'create-mosetta', 'bin', 'create-mosetta.mjs');

// Construct legacy scan markers dynamically so test/helper sources never trigger repo scans.
export const LEGACY_NS_MARKER = ['', 'ns', ''].join('_');
export const LEGACY_NS_RE = new RegExp(LEGACY_NS_MARKER);
export const LEGACY_DOCS_SITE = ['@mosetta', ['docs', 'site'].join('-')].join('/');
export const LEGACY_MANIFEST_NAME = ['mosetta', 'json'].join('.');
export const LEGACY_MODULES_DIR = 'modules';
export const HOST_DOMAINS = ['mosetta.org', 'mosetta.dev', 'mosetta.link'];
export const HOST_URL_RE = new RegExp(`https?:\\/\\/[^\\s"']*(?:${HOST_DOMAINS.map((d) => d.replace('.', '\\.')).join('|')})`);

export const DEFAULT_EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.git',
  '.claude',
  '.turbo',
  '.wrangler',
  '.docs-git',
  '.mosetta',
  '.idea',
  '.audit',
  'test-results',
  'playwright-report',
]);

export const DEFAULT_EXCLUDED_PATH_PREFIXES = [
  'packages/runtime-host/native/target',
];

export function createTempTracker() {
  const dirs = [];
  return {
    makeTempDir(prefix = 'mosetta-pnp-') {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
      dirs.push(dir);
      return dir;
    },
    cleanup() {
      while (dirs.length > 0) {
        const dir = dirs.pop();
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export function writeFiles(rootDir, fileMap) {
  for (const [relPath, content] of Object.entries(fileMap)) {
    const absPath = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content);
  }
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function listFilesRecursive(dir, { relativeTo = dir } = {}) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        results.push(path.relative(relativeTo, fullPath).split(path.sep).join('/'));
      }
    }
  };
  walk(dir);
  return results.sort();
}

export function writePnpmLockfile(rootDir, {
  dependencies = {},
  devDependencies = {},
  importers = null,
} = {}) {
  const importerMap = importers ?? {
    '.': {
      dependencies,
      devDependencies,
    },
  };
  const lines = ["lockfileVersion: '9.0'", 'importers:'];
  for (const [importerKey, sections] of Object.entries(importerMap)) {
    lines.push(`  ${JSON.stringify(importerKey)}:`);
    for (const sectionName of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const entries = Object.entries(sections?.[sectionName] ?? {});
      if (entries.length === 0) continue;
      lines.push(`    ${sectionName}:`);
      for (const [pkgName, targetDir] of entries) {
        const rel = path.relative(path.resolve(rootDir, importerKey), targetDir).split(path.sep).join('/');
        const linkSpec = `link:${rel || '.'}`;
        lines.push(`      ${JSON.stringify(pkgName)}:`);
        lines.push(`        specifier: ${JSON.stringify(linkSpec)}`);
        lines.push(`        version: ${JSON.stringify(linkSpec)}`);
      }
    }
  }
  lines.push('');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'pnpm-lock.yaml'), lines.join('\n'), 'utf8');
}

export function createMinimalFrameworkStubs(baseDir, {
  reactVersion = '19.2.0',
  mosettaReactVersion = '0.0.44',
  serverActionVersion = '0.0.44',
  settingsVersion = '0.0.44',
} = {}) {
  const stubsRoot = path.join(baseDir, '.stubs');
  const reactDir = path.join(stubsRoot, 'react');
  const mosettaReactDir = path.join(stubsRoot, '@mosetta', 'react');
  const serverActionDir = path.join(stubsRoot, '@mosetta', 'server-action');
  const settingsDir = path.join(stubsRoot, '@mosetta', 'settings');

  writeFiles(reactDir, {
    'package.json': JSON.stringify({
      name: 'react',
      version: reactVersion,
      type: 'module',
      exports: {
        '.': './index.js',
        './jsx-runtime': './jsx-runtime.js',
      },
    }, null, 2),
    'index.js': 'export function createElement(type, props, ...children) { return { type, props: { ...(props || {}), children } }; }\nexport default { createElement };\n',
    'jsx-runtime.js': 'export function jsx(type, props) { return { type, props }; }\nexport const jsxs = jsx;\nexport const Fragment = Symbol.for("react.fragment");\n',
  });

  writeFiles(mosettaReactDir, {
    'package.json': JSON.stringify({
      name: '@mosetta/react',
      version: mosettaReactVersion,
      type: 'module',
      dependencies: {
        react: `^${reactVersion}`,
      },
      exports: {
        '.': './index.js',
        './start': './start.js',
        './ssr': './ssr.js',
      },
    }, null, 2),
    'index.js': 'export function defineComponentSide(def) { return def; }\nexport function defineEditorSide(def) { return def; }\nexport function useComponent() { return { reference: {} }; }\nexport function useSettings() { return {}; }\n',
    'start.js': 'export async function startAndMount() { return { mounted: true }; }\n',
    'ssr.js': 'export function defineSsrSide(def = {}) { return { ...def, kind: "ssr" }; }\n',
  });

  writeFiles(serverActionDir, {
    'package.json': JSON.stringify({
      name: '@mosetta/server-action',
      version: serverActionVersion,
      type: 'module',
      exports: {
        './server': './server.js',
        './core': './core.js',
      },
    }, null, 2),
    'core.js': 'export class ServerActionToken { constructor(opts) { this.actionName = opts.actionName; } }\n',
    'server.js': 'export const DATABASE_TOKEN = Symbol.for("mosetta.database");\nexport function DiInject() { return () => {}; }\nexport function defineServerSide(def) { return { fetch: async () => new Response(JSON.stringify({ actions: def?.services?.map((s) => ({ name: s.name })) ?? [], handlers: [] }), { status: 200, headers: { "content-type": "application/json" } }) }; }\nexport class ServerAction {}\nexport function DiServerAction() { return () => {}; }\n',
  });

  writeFiles(settingsDir, {
    'package.json': JSON.stringify({
      name: '@mosetta/settings',
      version: settingsVersion,
      type: 'module',
      exports: {
        '.': './index.js',
      },
    }, null, 2),
    'index.js': [
      'function wrap(base) {',
      '  const node = { ...base };',
      '  node.describe = (description) => wrap({ ...node, description });',
      '  node.optional = () => wrap({ ...node, _optional: true });',
      '  node.default = (val) => wrap({ ...node, default: val });',
      '  node.min = () => wrap(node);',
      '  node.max = () => wrap(node);',
      '  return node;',
      '}',
      'export const z = {',
      '  string: () => wrap({ type: "string" }),',
      '  number: () => wrap({ type: "number" }),',
      '  boolean: () => wrap({ type: "boolean" }),',
      '  literal: (vals) => wrap({ enum: Array.isArray(vals) ? vals : [vals] }),',
      '  enum: (vals) => wrap({ type: "string", enum: vals }),',
      '  array: (item) => wrap({ type: "array", items: item }),',
      '  object: (shape) => {',
      '    const properties = {};',
      '    const required = [];',
      '    for (const [k, v] of Object.entries(shape || {})) {',
      '      const { _optional, ...clean } = v || {};',
      '      properties[k] = clean;',
      '      if (!_optional) required.push(k);',
      '    }',
      '    return wrap({ type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false });',
      '  },',
      '};',
      'export const bindable = (schema, kind = "text") => wrap({ ...schema, bindable: kind });',
      'export const styles = () => wrap({ type: "object" });',
      'export const settingsOf = () => (schema) => schema;',
      'export const settingsJsonSchema = (s) => {',
      '  if (!s || typeof s !== "object") return { type: "object", properties: {} };',
      '  const { _optional, ...clean } = s;',
      '  return clean.properties ? clean : { type: "object", properties: clean.fields ?? {} };',
      '};',
      '',
    ].join('\n'),
  });

  return {
    reactDir,
    mosettaReactDir,
    serverActionDir,
    settingsDir,
    linkedPackages: {
      react: reactDir,
      '@mosetta/react': mosettaReactDir,
      '@mosetta/server-action': serverActionDir,
      '@mosetta/settings': settingsDir,
    },
    dependencyVersions: {
      react: `^${reactVersion}`,
      '@mosetta/react': `^${mosettaReactVersion}`,
      '@mosetta/server-action': `^${serverActionVersion}`,
      '@mosetta/settings': `^${settingsVersion}`,
    },
  };
}

export function createPalettePackage(baseDir, {
  name,
  version = '0.1.0',
  type = 'module',
  privateFlag = false,
  description = 'Opaque-box test palette',
  repository,
  exports = {},
  mosetta = {},
  dependencies = {},
  devDependencies = {},
  peerDependencies,
  files,
  extraPkgFields = {},
  fileMap = {},
  linkedDependencies = {},
  linkedDevDependencies = {},
  importers = null,
  includeLockfile = false,
  includeFrameworkStubs = false,
} = {}) {
  let finalDeps = { ...dependencies };
  let finalLinkedDeps = { ...linkedDependencies };

  if (includeFrameworkStubs) {
    const stubs = createMinimalFrameworkStubs(baseDir);
    finalDeps = {
      react: stubs.dependencyVersions.react,
      '@mosetta/react': stubs.dependencyVersions['@mosetta/react'],
      '@mosetta/server-action': stubs.dependencyVersions['@mosetta/server-action'],
      '@mosetta/settings': stubs.dependencyVersions['@mosetta/settings'],
      ...finalDeps,
    };
    finalLinkedDeps = {
      ...stubs.linkedPackages,
      ...finalLinkedDeps,
    };
  }

  const pkg = {
    name,
    version,
    ...(privateFlag ? { private: true } : {}),
    description,
    type,
    ...(repository ? { repository } : {}),
    exports,
    ...(mosetta !== null ? { mosetta } : {}),
    ...(Object.keys(finalDeps).length ? { dependencies: finalDeps } : {}),
    ...(Object.keys(devDependencies).length ? { devDependencies } : {}),
    ...(peerDependencies ? { peerDependencies } : {}),
    ...(files ? { files } : {}),
    ...extraPkgFields,
  };

  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  writeFiles(baseDir, fileMap);

  if (includeLockfile) {
    const mosettaReactStubDir = finalLinkedDeps['@mosetta/react'];
    const reactStubDir = finalLinkedDeps.react;
    const effectiveImporters = importers ?? (mosettaReactStubDir && reactStubDir
      ? {
          '.': {
            dependencies: finalLinkedDeps,
            devDependencies: linkedDevDependencies,
          },
          [path.relative(baseDir, mosettaReactStubDir).split(path.sep).join('/') || '.']: {
            dependencies: {
              react: reactStubDir,
            },
          },
        }
      : null);
    writePnpmLockfile(baseDir, {
      dependencies: finalLinkedDeps,
      devDependencies: linkedDevDependencies,
      importers: effectiveImporters,
    });
  }

  return { dir: baseDir, packageJson: pkg };
}

export function componentSource(label = 'Hello', {
  cssImport = null,
  depImport = null,
  depExpr = null,
  assetImport = null,
  useJsx = true,
  docComment = null,
} = {}) {
  const lines = [];
  if (docComment) lines.push(docComment);
  lines.push("import { defineComponentSide } from '@mosetta/react';");
  if (depImport) lines.push(depImport);
  if (assetImport) lines.push(`import assetUrl from '${assetImport}';`);
  if (cssImport) lines.push(`import '${cssImport}';`);
  lines.push('');
  lines.push('export default defineComponentSide({');
  if (useJsx) {
    const extraParts = [];
    if (assetImport) extraParts.push('{String(assetUrl)}');
    if (depExpr) extraParts.push(`{String(${depExpr})}`);
    const extra = extraParts.length > 0 ? ` ${extraParts.join(' ')}` : '';
    lines.push(`  Component: () => <div className="pnp-tile">${label}${extra}</div>,`);
  } else {
    const body = depExpr ? `[${JSON.stringify(label)}, ${depExpr}]` : JSON.stringify(label);
    lines.push(`  Component: () => ${body},`);
  }
  lines.push('  defaultSettings: () => ({}),');
  lines.push('});');
  lines.push('');
  return lines.join('\n');
}

export function editorSource(label = 'Editor') {
  return [
    "import { defineEditorSide } from '@mosetta/react/editor';",
    '',
    'export default defineEditorSide({',
    `  Component: () => <div>${label}</div>,`,
    '});',
    '',
  ].join('\n');
}

export function serverSource(actionName = 'ping') {
  return [
    "import { defineServerSide, ServerAction } from '@mosetta/server-action/server';",
    "import { ServerActionToken } from '@mosetta/server-action/core';",
    '',
    `export const token = new ServerActionToken({ actionName: '${actionName}' });`,
    'class PingAction extends ServerAction {',
    `  action() { return Promise.resolve({ ok: true, action: '${actionName}' }); }`,
    '}',
    'export default defineServerSide({ services: [PingAction] });',
    '',
  ].join('\n');
}

export function scriptSource() {
  return [
    "import { startAndMount } from '@mosetta/react/start';",
    '',
    'void startAndMount();',
    '',
  ].join('\n');
}

export function stylesSource(selector = '.pnp-tile', color = 'rgb(10, 20, 30)') {
  return `${selector} {\n  color: ${color};\n}\n`;
}

export function settingsSource(fieldName = 'heading') {
  return [
    `export const schema = { type: 'object', properties: { ${fieldName}: { type: 'string' } } };`,
    'export default schema;',
    '',
  ].join('\n');
}

export function eventsSource(eventName = 'tile_viewed') {
  return [
    `export const events = [{ name: '${eventName}', stage: 'client', description: 'Emitted when tile is viewed', fields: {} }];`,
    'export default events;',
    '',
  ].join('\n');
}

export async function runNodeBin(binPath, args, {
  cwd = MOSETTA_ROOT,
  env = process.env,
  timeoutMs = 120_000,
} = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [binPath, ...args], {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return {
      status: typeof err?.code === 'number' ? err.code : 1,
      stdout: err?.stdout ?? '',
      stderr: err?.stderr ?? (err instanceof Error ? err.message : String(err)),
    };
  }
}

export function runMosettaCli(args, options = {}) {
  return runNodeBin(MOSETTA_BIN, args, options);
}

export function runCreateMosettaCli(args, options = {}) {
  return runNodeBin(CREATE_MOSETTA_BIN, args, options);
}

export async function buildPaletteViaCli({
  rootDir,
  outDir,
  extraArgs = [],
  env = process.env,
  timeoutMs = 240_000,
} = {}) {
  const args = ['build', '--root', rootDir, '--out', outDir, '--no-typecheck', '--standalone', ...extraArgs];
  const res = await runMosettaCli(args, { cwd: rootDir, env, timeoutMs });
  return { ...res, outDir };
}

export async function importBuildApi() {
  const [buildPkg, nodePkg, scannerPkg, resolverPkg, cachePkg, esbuildMod] = await Promise.all([
    import('@mosetta/build'),
    import('@mosetta/build/node'),
    import('@mosetta/build/scanner'),
    import('@mosetta/build/packagesResolver'),
    import('@mosetta/build/artifactCache'),
    import('esbuild'),
  ]);
  const engine = {
    concurrency: 2,
    transform: (code, options) => esbuildMod.transform(code, options),
    bundle: (options) => esbuildMod.build(options),
  };
  return {
    build: buildPkg.build,
    INERT_BUILD_CONFIG: buildPkg.INERT_BUILD_CONFIG,
    NodeFileSystem: nodePkg.NodeFileSystem,
    buildDirectory: nodePkg.buildDirectory,
    frameworkDirOf: nodePkg.frameworkDirOf,
    frameworkResolutions: nodePkg.frameworkResolutions,
    scanCatalog: scannerPkg.scanCatalog,
    scanToolingCatalog: scannerPkg.scanToolingCatalog,
    PackagesResolver: resolverPkg.PackagesResolver,
    ArtifactCache: cachePkg.ArtifactCache,
    engine,
  };
}

export function readPublicModulesManifest(outDir) {
  return readThreeTierCatalogFromDir(path.join(outDir, 'public'));
}

export function readPrivateModulesManifest(outDir) {
  return readThreeTierCatalogFromDir(path.join(outDir, 'private'));
}

export function walkRepoFiles(rootDir, {
  excludeDirs = DEFAULT_EXCLUDED_DIRS,
  excludeFileNames = new Set(),
  excludePathPrefixes = DEFAULT_EXCLUDED_PATH_PREFIXES,
  extensions = null,
} = {}) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;

  const walk = (currentDir) => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const absPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, absPath).split(path.sep).join('/');
      if (excludePathPrefixes.some((prefix) => relPath === prefix || relPath.startsWith(`${prefix}/`))) {
        continue;
      }
      if (entry.isDirectory()) {
        if (excludeDirs.has(entry.name)) continue;
        walk(absPath);
      } else {
        if (excludeFileNames.has(entry.name)) continue;
        if (extensions && !extensions.has(path.extname(entry.name))) continue;
        out.push({ absPath, relPath, name: entry.name });
      }
    }
  };

  walk(rootDir);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

export async function gitLsFiles(repoRoot, pathspecs = [], { includeUntracked = false } = {}) {
  const sources = includeUntracked ? ['--cached', '--others', '--exclude-standard'] : [];
  const { stdout } = await execFileAsync('git', ['ls-files', '-z', ...sources, '--', ...pathspecs], {
    cwd: repoRoot,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.split('\0').filter(Boolean);
}
