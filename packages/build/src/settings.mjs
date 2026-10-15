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

const ENTRY = (file) => `export { settings } from ${JSON.stringify(`./${path.basename(file)}`)};
export { settingsJsonSchema } from '@mosetta/settings';
`;

/** the JSON Schema of a block's settings and the files it came from */
export async function describeSettings(fileSystem, file, { resolver, engine, evaluate, frameworkDir, sourceBase }) {
  const watched = new Set([file]);
  const result = await engine.bundle({
    stdin: { contents: ENTRY(file), resolveDir: path.dirname(file), sourcefile: 'settings.entry.ts', loader: 'ts' },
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
  const described = await evaluate(result.outputFiles[0].text);
  if (!described?.settings || typeof described.settingsJsonSchema !== 'function') {
    throw new Error(`${file}: exports no \`settings\` schema`);
  }
  return { schema: described.settingsJsonSchema(described.settings), watchFiles: [...watched] };
}
