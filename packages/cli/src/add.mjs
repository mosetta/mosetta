/**
 * @doc mosetta add
 *
 * `mosetta add tile <name> [--settings] [--no-settings] [--server] [--no-ui] [--no-styles]` —
 * scaffold a new portable Mosetta tile inside `tiles/<name>/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadScaffold } from './serverPackage.mjs';
import { sectionLog, silentLog } from './log.mjs';

function readBrand(root) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'mosetta.json'), 'utf8'));
    if (typeof manifest?.brand === 'string' && manifest.brand.trim()) {
      return manifest.brand.trim();
    }
  } catch { /* fall back to default brand when mosetta.json is absent */ }
  return 'app';
}

/** Parse CLI arguments for `mosetta add tile <name> [--settings|--no-settings] [--server] [--no-ui] [--no-styles]`. */
export function parseAddArgs(args) {
  const positional = [];
  let settings = true;
  let server = false;
  let ui = true;
  let styles = true;
  let overwrite = false;
  let description;

  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--settings') {
      settings = true;
    } else if (word === '--no-settings') {
      settings = false;
    } else if (word === '--server') {
      server = true;
    } else if (word === '--no-ui') {
      ui = false;
    } else if (word === '--no-styles') {
      styles = false;
    } else if (word === '--overwrite') {
      overwrite = true;
    } else if (word === '--description') {
      description = args[i + 1];
      i += 1;
    } else if (word === '--root') {
      i += 1;
    } else if (!word.startsWith('-')) {
      positional.push(word);
    }
  }

  return {
    kind: positional[0] ?? null,
    name: positional[1] ?? null,
    settings,
    server,
    ui,
    styles,
    overwrite,
    description,
  };
}

export async function addTile(root, {
  kind = 'tile',
  name,
  brand,
  ui,
  noUi = false,
  settings,
  noSettings = false,
  server = false,
  styles,
  noStyles = false,
  description,
  overwrite = false,
  quiet = false,
  log = quiet ? silentLog : sectionLog('add'),
} = {}) {
  if (kind !== 'tile') {
    throw new Error(`add: unsupported target "${kind ?? ''}" — use: mosetta add tile <name> [--server] [--no-settings] [--no-ui] [--no-styles]`);
  }

  const scaffold = await loadScaffold();
  const check = scaffold.ScaffoldNames.validateTileName(name);
  if (!check.ok) {
    throw new Error(check.error);
  }

  const resolvedBrand = brand ?? readBrand(root);
  const resolvedUi = ui ?? !noUi;
  const resolvedSettings = settings ?? !noSettings;
  const resolvedServer = Boolean(server);
  const resolvedStyles = styles ?? !noStyles;

  const files = new scaffold.TileScaffold().generate({
    name: check.name,
    brand: resolvedBrand,
    ui: resolvedUi,
    settings: resolvedSettings,
    server: resolvedServer,
    styles: resolvedStyles,
    ...(description ? { description } : {}),
  });
  const result = new scaffold.ScaffoldWriter().write(root, files, { overwrite });

  log(`Added tile "${check.name}" (${result.created.length} file(s)):\n${result.created.map((f) => `  + ${f}`).join('\n')}`);

  return {
    name: check.name,
    brand: resolvedBrand,
    created: result.created,
    absolutePaths: result.absolutePaths,
  };
}
