/**
 * @doc mosetta add
 *
 * `mosetta add tile <name> [--settings] [--no-settings] [--server] [--no-ui] [--no-styles] [--no-test]` —
 * scaffold a new portable Mosetta tile inside `tiles/<name>/` and register it in `package.json#exports`.
 * In a project that has `@mosetta/testing`, a starter test `tests/<name>.test.ts` comes with the tile,
 * so `pnpm test` finds and passes it at once; `--no-test` leaves it out.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadScaffold } from './serverPackage.mjs';
import { sectionLog, silentLog } from './log.mjs';

/** Parse CLI arguments for `mosetta add tile <name> [--settings|--no-settings] [--server] [--no-ui] [--no-styles] [--no-test]`. */
export function parseAddArgs(args) {
  const positional = [];
  let settings = true;
  let server = false;
  let ui = true;
  let styles = true;
  let test = true;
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
    } else if (word === '--no-test') {
      test = false;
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
    test,
    overwrite,
    description,
  };
}

/** The project's `package.json` as parsed under `root`, or null where there is none or it does not parse. */
function packageOf(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  } catch {
    // fallback: no readable manifest — the tile is added without a starter test
    return null;
  }
}

function declaresTesting(pkg) {
  return [pkg.dependencies, pkg.devDependencies].some((deps) => deps?.['@mosetta/testing'] !== undefined);
}

/** The live revision document of a page kept under `pages/`: `{ name, meta, document }`, or null. */
function livePageOf(root, preferred) {
  const pagesDir = path.join(root, 'pages');
  if (!fs.existsSync(pagesDir)) return null;
  const names = fs.readdirSync(pagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => Number(b === preferred) - Number(a === preferred) || a.localeCompare(b));
  for (const name of names) {
    const meta = `pages/${name}/page.json`;
    try {
      const { live } = JSON.parse(fs.readFileSync(path.join(root, meta), 'utf8'));
      if (!Number.isInteger(live) || live < 1) continue;
      const document = `pages/${name}/versions/${live}.json`;
      if (fs.existsSync(path.join(root, document))) return { name, meta, document };
    } catch {
      // fallback: an unreadable page meta is skipped, the next page is looked at
    }
  }
  return null;
}

/** The three steps that follow a new tile: where it goes on a page, where `z` comes from, and the test. */
export function addNextSteps(root, { name, ui, settings, test = true, withTest }) {
  const pkg = packageOf(root);
  const reference = typeof pkg?.name === 'string' && typeof pkg?.version === 'string'
    ? `${pkg.name}@${pkg.version}/${name}`
    : `<this package>@<version>/${name}`;
  const page = ui ? livePageOf(root, 'home') : null;
  const placement = !ui
    ? 'Call it from a component: useServerAction({ token: the ServerActionToken of '
      + `\`tiles/${name}/${name}Common.ts\` }) — server-only tiles are not placed on a page`
    : page
      ? `Put it on the page ${page.name}: add the node below to "children" in \`${page.document}\`\n`
        + `     (the live revision named by \`${page.meta}\`):\n`
        + `       ${JSON.stringify({ id: `${kebabCaseOf(name)}-1`, reference, children: [] })}`
      : `Reference it from a page or a prefab as "${reference}" — no live page was found under pages/`;
  const zod = 'In a settings schema import z from the SDK: import { z } from \'@mosetta/settings\''
    + ` — the project has no zod of its own${settings ? ` (\`tiles/${name}/${name}.settings.ts\`)` : ''}`;
  const testStep = withTest
    ? `pnpm test  # runs tests/${name}.test.ts (Vitest + @mosetta/testing), then: npx mosetta build`
    : `pnpm test, then npx mosetta build${test ? '  # no starter test was written: @mosetta/testing is not in package.json' : ''}`;
  return [placement, zod, testStep];
}

/** A tile name as the scaffold's page documents write node ids: `pricingCard` → `pricing-card`. */
function kebabCaseOf(name) {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

export async function addTile(root, {
  kind = 'tile',
  name,
  ui,
  noUi = false,
  settings,
  noSettings = false,
  server = false,
  styles,
  noStyles = false,
  test = true,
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

  const resolvedUi = ui ?? !noUi;
  const resolvedSettings = settings ?? !noSettings;
  const resolvedServer = Boolean(server);
  const resolvedStyles = styles ?? !noStyles;
  const pkg = packageOf(root);
  const withTest = Boolean(test) && pkg !== null && declaresTesting(pkg);

  const files = new scaffold.TileScaffold().generate({
    name: check.name,
    ui: resolvedUi,
    settings: resolvedSettings,
    server: resolvedServer,
    styles: resolvedStyles,
    ...(description ? { description } : {}),
    ...(withTest ? { withTest: true } : {}),
  });
  const result = new scaffold.ScaffoldWriter().write(root, files, { overwrite });

  let exportsUpdated = false;
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const reg = scaffold.TileScaffold.registerPackageExport(fs.readFileSync(pkgPath, 'utf8'), {
      name: check.name,
      ui: resolvedUi,
      server: resolvedServer,
    });
    if (reg.updated) {
      fs.writeFileSync(pkgPath, reg.text, 'utf8');
      exportsUpdated = true;
    }
  }

  const steps = addNextSteps(root, {
    name: check.name,
    ui: resolvedUi,
    settings: resolvedSettings,
    test: Boolean(test),
    withTest,
  }).map((step, index) => `  ${index + 1}. ${step}`);
  log(`Added tile "${check.name}" (${result.created.length} file(s))${exportsUpdated ? ' and registered in package.json#exports' : ''}:\n${result.created.map((f) => `  + ${f}`).join('\n')}\n\nNext steps:\n${steps.join('\n')}`);

  return {
    name: check.name,
    exportsUpdated,
    created: result.created,
    absolutePaths: result.absolutePaths,
  };
}
