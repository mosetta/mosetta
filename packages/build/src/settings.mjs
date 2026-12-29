import { projectTsconfig } from './projectTsconfig.mjs';
import { path } from './nodeApi.mjs';
import { portResolveEsbuild } from './plugins/portResolveEsbuild.mjs';
import { monolithCompat, monolithCompatOptions } from './plugins/monolithCompat.mjs';
import { MONOLITH_CONDITIONS } from './conditions.mjs';
import { emittedExternalImports } from './serverImports.mjs';
import { checkServerFacetBundle, createPreflightError } from './preflight.mjs';

// A BLOCK'S SETTINGS SCHEMA (and optional versioned `migrations`) in its catalog entry. A block
// may describe what its node keeps in `settings` — `<name>/<name>.settings.ts` beside its module,
// exporting `settings` (a schema of @mosetta/settings) and optionally `migrations` (a pure map of
// X.Y.Z version -> (settings) => nextSettings). The build bundles that file with what turns it
// into JSON Schema and has the HOST run it (`evaluate`), validates `defaultSettings()` against
// the Zod schema, and bundles a tree-shaken zero-Zod `component.migrations.mjs` artifact when
// `migrations` is exported.

export const SETTINGS_SUFFIX = '.settings.ts';
export const MIGRATIONS_ARTIFACT_NAME = 'component.migrations.mjs';

const SETTINGS_SCHEMA_HINT = 'export `settings = settingsOf<T>()(z.object({ ... }))` from `@mosetta/settings` and declare `@mosetta/settings` in `dependencies`';
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

const ENTRY = (file, settingsImport = '@mosetta/settings') => `import * as _settingsMod from ${JSON.stringify(`./${path.basename(file)}`)};
export const settings = _settingsMod.settings;
export const hasMigrations = 'migrations' in _settingsMod && _settingsMod.migrations !== undefined;
export const migrations = _settingsMod.migrations;
${settingsImport ? `export { settingsJsonSchema } from ${JSON.stringify(settingsImport)};\n` : ''}`;

const MIGRATIONS_ENTRY = (file) => `export { migrations } from ${JSON.stringify(`./${path.basename(file)}`)};\n`;

function resolveSettingsImport(resolver, file) {
  try {
    resolver.resolve('@mosetta/settings', path.dirname(file), MONOLITH_CONDITIONS);
    return '@mosetta/settings';
  } catch (err) {
    if (err?.code === 'DEV_DEPENDENCY') {
      throw new Error(`${file}: ${err.message}`, { cause: err });
    }
    try {
      return resolver.resolveFramework('@mosetta/settings');
    } catch {
      return null;
    }
  }
}

function formatZodIssues(issues) {
  if (!Array.isArray(issues) || !issues.length) return 'schema validation failed';
  return issues
    .slice(0, 8)
    .map((issue) => {
      const loc = Array.isArray(issue?.path) && issue.path.length ? `${issue.path.join('.')}: ` : '';
      return `${loc}${issue?.message ?? 'invalid value'}`;
    })
    .join('; ');
}

function validateDefaultSettingsWithZod(file, zodSchema, check) {
  if (!check) return { value: undefined };
  if (check.callError) {
    throw createPreflightError(
      'INVALID_DEFAULT_SETTINGS',
      `${file}: defaultSettings() threw an error during preflight: ${check.callError}`,
    );
  }
  if (!check.hasDefaultSettings && check.isRoot) {
    return { value: undefined };
  }
  if (check.usedExternalStub || (check.loadError && !check.hasDefaultSettings)) {
    return { value: undefined };
  }
  const candidate = check.hasDefaultSettings ? check.value : {};
  if (typeof zodSchema?.safeParse === 'function') {
    const parsed = zodSchema.safeParse(candidate);
    if (!parsed.success) {
      const detail = formatZodIssues(parsed.error?.issues);
      const reason = check.hasDefaultSettings
        ? `defaultSettings() does not match its own settings schema (${detail})`
        : `missing defaultSettings() and empty {} does not match settings schema (${detail})`;
      throw createPreflightError('INVALID_DEFAULT_SETTINGS', `${file}: ${reason}`);
    }
    if (check.hasDefaultSettings && candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      try {
        return { value: JSON.parse(JSON.stringify(candidate)) };
      } catch {
        return { value: undefined };
      }
    }
  }
  return { value: undefined };
}

function validateMigrationsExport(file, migrations) {
  if (migrations === null || typeof migrations !== 'object' || Array.isArray(migrations)) {
    throw createPreflightError(
      'INVALID_MIGRATIONS',
      `${file}: exported \`migrations\` must be a plain object mapping strict X.Y.Z versions to functions`,
    );
  }
  const versions = [];
  for (const [ver, fn] of Object.entries(migrations)) {
    if (!SEMVER_RE.test(ver)) {
      throw createPreflightError(
        'INVALID_MIGRATIONS',
        `${file}: migration key "${ver}" must be a strict X.Y.Z version`,
      );
    }
    if (typeof fn !== 'function') {
      throw createPreflightError(
        'INVALID_MIGRATIONS',
        `${file}: migration "${ver}" must be a function (settings) => nextSettings`,
      );
    }
    versions.push(ver);
  }
  versions.sort((a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    return (pa[0] - pb[0]) || (pa[1] - pb[1]) || (pa[2] - pb[2]);
  });
  return versions;
}

function migrationsSettingsStubPlugin() {
  return {
    name: 'mosetta-migrations-settings-stub',
    setup(build) {
      build.onResolve({ filter: /^@mosetta\/settings$/ }, () => ({
        path: 'mosetta-settings-stub',
        namespace: 'mosetta-mig-stub',
      }));
      build.onLoad({ filter: /.*/, namespace: 'mosetta-mig-stub' }, () => ({
        contents: `
const noop = new Proxy(function(){ return noop; }, { get: () => noop, apply: () => noop });
export const z = noop;
export const settingsOf = () => (s) => s;
export const bindable = (s) => s;
export const styles = () => noop;
export const settingsJsonSchema = () => ({});
export const defineMigrations = (m) => m;
`,
        loader: 'js',
      }));
    },
  };
}

async function bundleMigrationsArtifact(fileSystem, file, { resolver, engine, frameworkDir, sourceBase, mode, full, watched }) {
  const result = await engine.bundle({
    metafile: true,
    ...projectTsconfig(fileSystem, sourceBase, file, watched, resolver),
    stdin: { contents: MIGRATIONS_ENTRY(file), resolveDir: path.dirname(file), sourcefile: 'migrations.entry.ts', loader: 'ts' },
    bundle: true,
    treeShaking: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    minify: mode === 'production',
    write: false,
    logLevel: 'silent',
    plugins: [
      migrationsSettingsStubPlugin(),
      monolithCompat(fileSystem, resolver),
      portResolveEsbuild(fileSystem, resolver, frameworkDir, MONOLITH_CONDITIONS, watched),
    ],
    ...monolithCompatOptions(),
    ...(sourceBase ? { absWorkingDir: sourceBase } : {}),
  });
  const jsCode = result.outputFiles[0].text;
  checkServerFacetBundle({ full: full || file, facet: 'migrations', jsCode, externalImports: emittedExternalImports(result) });
  return jsCode;
}

/** the JSON Schema (and optional bundled migrations + validated defaultSettings) of a block's settings */
export async function describeSettings(fileSystem, file, {
  resolver,
  engine,
  evaluate,
  frameworkDir,
  sourceBase,
  mode = 'production',
  full = file,
  defaultSettingsCheck = null,
  extraWatchFiles = [],
}) {
  const watched = new Set([file, ...extraWatchFiles]);
  const settingsImport = resolveSettingsImport(resolver, file);
  let result;
  try {
    result = await engine.bundle({
      ...projectTsconfig(fileSystem, sourceBase, file, watched, resolver),
      stdin: { contents: ENTRY(file, settingsImport), resolveDir: path.dirname(file), sourcefile: 'settings.entry.ts', loader: 'ts' },
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      write: false,
      logLevel: 'silent',
      plugins: [monolithCompat(fileSystem, resolver), portResolveEsbuild(fileSystem, resolver, frameworkDir, MONOLITH_CONDITIONS, watched)],
      ...monolithCompatOptions(),
      ...(sourceBase ? { absWorkingDir: sourceBase } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!settingsImport && msg.includes('@mosetta/settings')) {
      throw new Error(`${file}: cannot resolve \`@mosetta/settings\` (${SETTINGS_SCHEMA_HINT})`, { cause: err });
    }
    throw err;
  }
  const described = await evaluate(result.outputFiles[0].text);
  if (!described || !('settings' in described) || described.settings == null) {
    throw new Error(`${file}: exports no \`settings\` schema (${SETTINGS_SCHEMA_HINT})`);
  }
  if (!settingsImport) {
    throw new Error(`${file}: exported \`settings\` requires \`@mosetta/settings\` (${SETTINGS_SCHEMA_HINT})`);
  }
  if (typeof described.settingsJsonSchema !== 'function') {
    throw new Error(`${file}: \`@mosetta/settings\` exports no \`settingsJsonSchema\` (${SETTINGS_SCHEMA_HINT})`);
  }
  let schema;
  try {
    schema = described.settingsJsonSchema(described.settings);
  } catch (err) {
    throw new Error(
      `${file}: exported \`settings\` is not a valid Zod schema (${SETTINGS_SCHEMA_HINT}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  const { value: defaultSettings } = validateDefaultSettingsWithZod(file, described.settings, defaultSettingsCheck);

  let migrations = null;
  if (described.hasMigrations) {
    const versions = validateMigrationsExport(file, described.migrations);
    if (versions.length > 0) {
      const jsCode = await bundleMigrationsArtifact(fileSystem, file, {
        resolver,
        engine,
        frameworkDir,
        sourceBase,
        mode,
        full,
        watched,
      });
      migrations = { file: MIGRATIONS_ARTIFACT_NAME, versions, jsCode };
    }
  }

  return {
    schema,
    ...(defaultSettings !== undefined ? { defaultSettings } : {}),
    ...(migrations ? { migrations } : {}),
    watchFiles: [...watched],
  };
}
