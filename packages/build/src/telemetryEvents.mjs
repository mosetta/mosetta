import { projectTsconfig } from './projectTsconfig.mjs';
import { path } from './nodeApi.mjs';
import { portResolveEsbuild } from './plugins/portResolveEsbuild.mjs';
import { monolithCompat, monolithCompatOptions } from './plugins/monolithCompat.mjs';
import { MONOLITH_CONDITIONS } from './conditions.mjs';

// A TILE'S OR PALETTE'S TELEMETRY EVENTS SCHEMA in its catalog entry. A tile may declare the
// custom telemetry events it emits — `<stem>.events.ts` beside its component module or via
// `mosetta:events` in `package.json#exports` — or a palette may declare shared events via
// `package.json#mosetta` (`"telemetryEvents": "./..."`) or `telemetry.events.ts`, exporting
// `TelemetrySchemaValidator.defineEvents([TelemetrySchemaValidator.defineEvent(...), ...])`. The build bundles that file and has
// the host `evaluate` it into plain JSON schemas for `modules.json`.

export const TELEMETRY_EVENTS_SUFFIX = '.events.ts';
export const PALETTE_TELEMETRY_EVENTS_FILE = 'telemetry.events.ts';

const EVENT_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._:-]{0,95}$/;

const ENTRY = (file) => `import * as mod from ${JSON.stringify(`./${path.basename(file)}`)};
export const telemetryEvents = mod.telemetryEvents ?? mod.default;
`;

function normalizeEventSchemas(raw, file) {
  if (!Array.isArray(raw)) {
    throw new Error(`${file}: exports no \`telemetryEvents\` array (use TelemetrySchemaValidator.defineEvents([...]))`);
  }
  const seen = new Set();
  const events = [];
  for (const item of raw) {
    const schema = item && typeof item === 'object'
      ? (item.schema && typeof item.schema === 'object'
        ? item.schema
        : (typeof item.toJSON === 'function' ? item.toJSON() : item))
      : null;
    if (!schema || typeof schema !== 'object' || typeof schema.name !== 'string' || !EVENT_NAME_RE.test(schema.name)) {
      throw new Error(`${file}: invalid telemetry event entry — use TelemetrySchemaValidator.defineEvent({...})`);
    }
    if (!schema.fields || typeof schema.fields !== 'object' || Array.isArray(schema.fields)) {
      throw new Error(`${file}: telemetry event "${schema.name}" has invalid fields`);
    }
    if (seen.has(schema.name)) {
      throw new Error(`${file}: duplicate telemetry event "${schema.name}"`);
    }
    seen.add(schema.name);
    // Deep-clone plain JSON data so nothing from the evaluated module leaks into the catalog.
    events.push(JSON.parse(JSON.stringify(schema)));
  }
  return events;
}

/** Extract JSON-serializable telemetry event schemas from a tile or palette `.events.ts` file. */
export async function describeTelemetryEvents(fileSystem, file, { resolver, engine, evaluate, frameworkDir, sourceBase }) {
  const watched = new Set([file]);
  const result = await engine.bundle({
    ...projectTsconfig(fileSystem, sourceBase, file, watched, resolver),
    stdin: { contents: ENTRY(file), resolveDir: path.dirname(file), sourcefile: 'telemetryEvents.entry.ts', loader: 'ts' },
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
  const events = normalizeEventSchemas(described?.telemetryEvents, file);
  return { events, watchFiles: [...watched] };
}
