/**
 * @doc mosetta init
 *
 * `mosetta init [dir] [--template starter|blank|blog] [--brand <name>] [--yes]` — create a new
 * Mosetta project with portable tiles, SSR pages, and local dev configuration.
 */
import path from 'node:path';
import readline from 'node:readline/promises';
import { loadScaffold } from './serverPackage.mjs';
import { sectionLog, silentLog } from './log.mjs';

const TEMPLATE_CHOICES = [
  { key: '1', id: 'starter', label: 'starter — Hero + SQLite Counter + live /' },
  { key: '2', id: 'blank', label: 'blank — minimal welcome block' },
  { key: '3', id: 'blog', label: 'blog — Post Header + SQLite Post List + / & /post/{slug}' },
];

/** Sanitize a directory or project name into a valid lower-kebab brand slug (`BRAND_NAME_RE`). */
export function sanitizeBrandName(raw, brandRe = /^[a-z][a-z0-9-]{1,47}$/) {
  let cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) cleaned = 'mosetta-app';
  if (!/^[a-z]/.test(cleaned)) cleaned = `app-${cleaned}`;
  if (cleaned.length < 2) cleaned = `${cleaned}-app`;
  cleaned = cleaned.slice(0, 48).replace(/-+$/, '');
  return brandRe.test(cleaned) ? cleaned : 'mosetta-app';
}

/** Parse CLI arguments for `mosetta init [dir] [--template <t>] [--brand <name>] [--ci github|gitlab|none] [--yes]`. */
export function parseInitArgs(args) {
  let dir;
  let template;
  let brand;
  let ci;
  let yes = false;
  let overwrite = false;
  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--yes' || word === '-y') {
      yes = true;
    } else if (word === '--overwrite') {
      overwrite = true;
    } else if (word === '--template') {
      template = args[i + 1];
      i += 1;
    } else if (word === '--brand') {
      brand = args[i + 1];
      i += 1;
    } else if (word === '--ci') {
      ci = args[i + 1]?.toLowerCase();
      i += 1;
    } else if (word === '--root') {
      i += 1;
    } else if (!word.startsWith('-') && dir === undefined) {
      dir = word;
    }
  }
  return { dir, template, brand, ci, yes, overwrite };
}

async function promptInitChoices({ defaultBrand, stdin, stdout, validateBrandName }) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    stdout.write('Select a project template:\n');
    for (const choice of TEMPLATE_CHOICES) {
      stdout.write(`  ${choice.key}) ${choice.label}\n`);
    }
    const rawTemplate = (await rl.question('Template [1]: ')).trim().toLowerCase();
    const matched = TEMPLATE_CHOICES.find((c) => c.key === rawTemplate || c.id === rawTemplate);
    if (rawTemplate && !matched) {
      throw new Error(`init: unknown template "${rawTemplate}" — choose starter, blank, or blog`);
    }
    const template = matched ? matched.id : 'starter';

    const rawBrand = (await rl.question(`Brand slug [${defaultBrand}]: `)).trim();
    const brand = rawBrand || defaultBrand;
    const check = validateBrandName(brand);
    if (!check.ok) throw new Error(check.error);
    return { template, brand: check.brand };
  } finally {
    rl.close();
  }
}

export async function initProject({
  dir,
  cwd = process.cwd(),
  template,
  brand,
  ci,
  version,
  yes = false,
  overwrite = false,
  quiet = false,
  stdin = process.stdin,
  stdout = process.stdout,
  log = quiet ? silentLog : sectionLog('init'),
} = {}) {
  const scaffold = await loadScaffold();
  const targetDir = path.resolve(cwd, dir ?? '.');
  const projectName = path.basename(targetDir) || 'mosetta-app';
  const defaultBrand = sanitizeBrandName(projectName, scaffold.BRAND_NAME_RE);

  let chosenTemplate = template;
  let chosenBrand = brand;
  const chosenCi = ci ?? 'none';
  if (chosenCi !== 'none' && !scaffold.CI_PROVIDERS.includes(chosenCi)) {
    throw new Error(`init: unknown --ci "${chosenCi}" — choose github, gitlab, or none`);
  }

  if (!chosenTemplate && !yes && stdin?.isTTY) {
    const prompted = await promptInitChoices({
      defaultBrand: chosenBrand ?? defaultBrand,
      stdin,
      stdout,
      validateBrandName: (value) => scaffold.ScaffoldNames.validateBrandName(value),
    });
    chosenTemplate = prompted.template;
    chosenBrand = chosenBrand ?? prompted.brand;
  } else {
    chosenTemplate = chosenTemplate ?? 'starter';
    chosenBrand = chosenBrand ?? defaultBrand;
  }

  const brandCheck = scaffold.ScaffoldNames.validateBrandName(chosenBrand);
  if (!brandCheck.ok) {
    throw new Error(brandCheck.error);
  }

  const files = new scaffold.ProjectScaffold().generate({
    name: projectName,
    brand: brandCheck.brand,
    template: chosenTemplate,
    ...(chosenCi !== 'none' ? { ci: chosenCi } : {}),
    ...(version ? { version } : {}),
  });
  const result = new scaffold.ScaffoldWriter().write(targetDir, files, { overwrite });

  const ciTokenUrl = chosenCi !== 'none'
    ? scaffold.CiScaffold.buildTokenUrl({ provider: chosenCi, project: brandCheck.brand })
    : null;
  const relDir = path.relative(cwd, targetDir);
  const steps = [
    ...(relDir && relDir !== '.' ? [`  cd ${relDir}`] : []),
    '  pnpm install  # or npm install',
    '  npx mosetta dev --open',
    '  npx mosetta add tile pricingCard --server',
    '  npx mosetta login && npx mosetta push --draft',
    ...(chosenCi === 'none'
      ? ['  npx mosetta ci init github  # or gitlab']
      : [`  # Create MOSETTA_TOKEN for CI/CD: ${ciTokenUrl}`]),
  ];
  log(`Created ${result.created.length} file(s) in ${targetDir} (template: ${chosenTemplate}, brand: ${brandCheck.brand}${chosenCi !== 'none' ? `, ci: ${chosenCi}` : ''}).\n\nNext steps:\n${steps.join('\n')}`);

  return {
    dir: targetDir,
    name: projectName,
    brand: brandCheck.brand,
    template: chosenTemplate,
    ...(chosenCi !== 'none' ? { ci: chosenCi } : {}),
    created: result.created,
    absolutePaths: result.absolutePaths,
  };
}
