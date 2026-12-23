/**
 * @doc mosetta init
 *
 * `mosetta init [dir] [--template starter|blank|blog] [--ci github|gitlab|none] [--yes]` —
 * create a new package-native Mosetta project with portable tiles, SSR pages, and local dev configuration.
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

/** Sanitize a directory name into a valid npm package name (`PACKAGE_NAME_RE`). */
export function sanitizePackageName(raw) {
  let cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) cleaned = 'mosetta-app';
  return cleaned.slice(0, 64);
}

/** Parse CLI arguments for `mosetta init [dir] [--template <t>] [--ci github|gitlab|none] [--yes]`. */
export function parseInitArgs(args) {
  let dir;
  let template;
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
    } else if (word === '--ci') {
      ci = args[i + 1]?.toLowerCase();
      i += 1;
    } else if (word === '--root') {
      i += 1;
    } else if (!word.startsWith('-') && dir === undefined) {
      dir = word;
    }
  }
  return { dir, template, ci, yes, overwrite };
}

async function promptInitChoices({ defaultName, stdin, stdout, validatePackageName }) {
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

    const rawName = (await rl.question(`Package name [${defaultName}]: `)).trim();
    const name = rawName || defaultName;
    const check = validatePackageName(name);
    if (!check.ok) throw new Error(check.error);
    return { template, name: check.name };
  } finally {
    rl.close();
  }
}

/** Derive a default package name from the user-supplied `dir` and resolved `targetDir`. */
function deriveDefaultPackageName(dir, targetDir, validatePackageName) {
  const dirBase = path.basename(targetDir) || 'mosetta-app';
  const parentBase = path.basename(path.dirname(targetDir));
  const rawSegments = typeof dir === 'string'
    ? dir.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean)
    : [];
  const hasExplicitScope = rawSegments.length >= 2 && rawSegments[rawSegments.length - 2].startsWith('@');
  if ((dir === undefined || dir === '.' || hasExplicitScope) && parentBase.startsWith('@')) {
    const scoped = `${parentBase}/${dirBase}`;
    if (validatePackageName(scoped).ok) return scoped;
    const sanitizedScoped = `@${sanitizePackageName(parentBase.slice(1))}/${sanitizePackageName(dirBase)}`;
    if (validatePackageName(sanitizedScoped).ok) return sanitizedScoped;
  }
  return validatePackageName(dirBase).ok ? dirBase : sanitizePackageName(dirBase);
}

export async function initProject({
  dir,
  cwd = process.cwd(),
  template,
  name,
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
  if (typeof dir === 'string' && !path.isAbsolute(dir)) {
    const resolved = path.resolve(cwd, dir);
    const relFromCwd = path.relative(path.resolve(cwd), resolved);
    if (relFromCwd === '..' || relFromCwd.startsWith(`..${path.sep}`)) {
      throw new Error(`init: target directory "${dir}" escapes working directory`);
    }
  }
  const targetDir = path.resolve(cwd, dir ?? '.');
  const defaultName = deriveDefaultPackageName(
    dir,
    targetDir,
    (value) => scaffold.ScaffoldNames.validatePackageName(value),
  );

  let chosenTemplate = template;
  let chosenName = name;
  const chosenCi = ci ?? 'none';
  if (chosenCi !== 'none' && !scaffold.CI_PROVIDERS.includes(chosenCi)) {
    throw new Error(`init: unknown --ci "${chosenCi}" — choose github, gitlab, or none`);
  }

  if (!chosenTemplate && !yes && stdin?.isTTY) {
    const prompted = await promptInitChoices({
      defaultName: chosenName ?? defaultName,
      stdin,
      stdout,
      validatePackageName: (value) => scaffold.ScaffoldNames.validatePackageName(value),
    });
    chosenTemplate = prompted.template;
    chosenName = chosenName ?? prompted.name;
  } else {
    chosenTemplate = chosenTemplate ?? 'starter';
    chosenName = chosenName ?? defaultName;
  }

  const nameCheck = scaffold.ScaffoldNames.validatePackageName(chosenName);
  if (!nameCheck.ok) {
    throw new Error(nameCheck.error);
  }

  const files = new scaffold.ProjectScaffold().generate({
    name: nameCheck.name,
    template: chosenTemplate,
    ...(chosenCi !== 'none' ? { ci: chosenCi } : {}),
    ...(version ? { version } : {}),
  });
  const result = new scaffold.ScaffoldWriter().write(targetDir, files, { overwrite });

  const ciTokenUrl = chosenCi !== 'none'
    ? scaffold.CiScaffold.buildTokenUrl({ provider: chosenCi, project: nameCheck.name })
    : null;
  const relDir = path.relative(cwd, targetDir);
  // every step enters the project folder by an absolute path, so each line works on its own: in a
  // shell that keeps `cd` and in one that does not (an agent's), in any order
  const enter = relDir && relDir !== '.' ? `cd "${targetDir.replaceAll('"', '\\"')}" && ` : '';
  const steps = [
    `${enter}pnpm install  # or: npm install`,
    `${enter}pnpm test  # starter tests: Vitest + @mosetta/testing`,
    `${enter}npx mosetta build  # typecheck, then build into dist/`,
    `${enter}npx mosetta add tile pricingCard --server  # a new tile and its starter test`,
    `${enter}pnpm test && npx mosetta build`,
    `${enter}npx mosetta dev --open  # opens the offline palette sandbox at http://localhost:3000; blocks until Ctrl+C`,
    `${enter}npx mosetta login && npx mosetta push --draft`,
    ...(chosenCi === 'none'
      ? [`${enter}npx mosetta ci init github  # or gitlab`]
      : ['  # Create MOSETTA_TOKEN for CI/CD: ' + ciTokenUrl]),
  ];
  const lead = enter
    ? 'Next steps — each line enters the project folder itself:'
    : 'Next steps (you are already in the project folder):';
  log(`Created ${result.created.length} file(s) in ${targetDir} (template: ${chosenTemplate}, package: ${nameCheck.name}${chosenCi !== 'none' ? `, ci: ${chosenCi}` : ''}).\n\n${lead}\n${steps.map((step) => `  ${step}`).join('\n')}`);

  return {
    dir: targetDir,
    name: nameCheck.name,
    template: chosenTemplate,
    ...(chosenCi !== 'none' ? { ci: chosenCi } : {}),
    created: result.created,
    absolutePaths: result.absolutePaths,
  };
}
