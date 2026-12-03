import { path } from './nodeApi.mjs';
import { portResolveEsbuild } from './plugins/portResolveEsbuild.mjs';
import { monolithCompat, monolithCompatOptions } from './plugins/monolithCompat.mjs';
import { MONOLITH_CONDITIONS } from './conditions.mjs';

// A BLOCK'S SETTINGS SCHEMA in its catalog entry. A block may describe what its node keeps in
// `settings` — `<name>/<name>.settings.ts` beside its module, exporting `settings` (a schema of
// @mosetta/settings). The build bundles that file with what turns it into JSON Schema and has the
// HOST run it: the build itself executes nothing (`evaluate` is a capability the environment
// supplies — the CLI runs it in node). Without one, the catalog goes without schemas: a block
// still works, only nothing can tell what it takes.

export const SETTINGS_SUFFIX = '.settings.ts';

const SETTINGS_SCHEMA_HINT = 'export `settings = settingsOf<T>()(z.object({ ... }))` from `@mosetta/settings` and declare `@mosetta/settings` in `dependencies`';

const ENTRY = (file, settingsImport = '@mosetta/settings') => `export { settings } from ${JSON.stringify(`./${path.basename(file)}`)};
${settingsImport ? `export { settingsJsonSchema } from ${JSON.stringify(settingsImport)};\n` : ''}`;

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

/** the JSON Schema of a block's settings and the files it came from */
export async function describeSettings(fileSystem, file, { resolver, engine, evaluate, frameworkDir, sourceBase }) {
  const watched = new Set([file]);
  const settingsImport = resolveSettingsImport(resolver, file);
  let result;
  try {
    result = await engine.bundle({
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
  try {
    return { schema: described.settingsJsonSchema(described.settings), watchFiles: [...watched] };
  } catch (err) {
    throw new Error(
      `${file}: exported \`settings\` is not a valid Zod schema (${SETTINGS_SCHEMA_HINT}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}
