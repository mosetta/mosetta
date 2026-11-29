/**
 * @doc mosetta ci
 *
 * `mosetta ci init [github|gitlab] [--branch <name>] [--pm pnpm|npm] [--overwrite]` — generate
 * ready-to-use CI/CD templates for GitHub Actions or GitLab CI that publish draft previews and run
 * version checks on pull/merge requests, and release the palette on pushes to the main branch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadScaffold } from './serverPackage.mjs';
import { sectionLog, silentLog } from './log.mjs';

/** Parse CLI arguments for `mosetta ci init [github|gitlab] [--branch <name>] [--pm pnpm|npm] [--overwrite]`. */
export function parseCiArgs(args) {
  const sub = args[1] ?? '';
  let provider;
  let branch = 'main';
  let packageManager;
  let overwrite = false;
  for (let i = 2; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--overwrite') {
      overwrite = true;
    } else if (word === '--branch') {
      branch = args[i + 1] ?? 'main';
      i += 1;
    } else if (word === '--pm' || word === '--package-manager') {
      packageManager = args[i + 1];
      i += 1;
    } else if (word === '--root') {
      i += 1;
    } else if (!word.startsWith('-') && provider === undefined) {
      provider = word.toLowerCase();
    }
  }
  return { sub, provider, branch, packageManager, overwrite };
}

function detectPackageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'package-lock.json'))) return 'npm';
  return 'pnpm';
}

function authOriginOfCabinet(cabinet) {
  if (typeof cabinet !== 'string' || !cabinet.trim()) return 'https://auth.mosetta.org';
  try {
    const url = new URL(cabinet.trim());
    if (url.hostname === 'platform.mosetta.org' || url.hostname === 'mosetta.org') return 'https://auth.mosetta.org';
    if (url.hostname === 'platform.mosetta.dev' || url.hostname === 'mosetta.dev') return 'https://auth.mosetta.dev';
    if (url.hostname.startsWith('platform.')) return `${url.protocol}//auth.${url.hostname.slice('platform.'.length)}${url.port ? `:${url.port}` : ''}`;
    return `${url.protocol}//auth.${url.hostname}${url.port ? `:${url.port}` : ''}`;
  } catch {
    return 'https://auth.mosetta.org';
  }
}

function readProjectHint(root) {
  const manifestPath = path.join(root, 'mosetta.json');
  if (!fs.existsSync(manifestPath)) return { project: undefined, authOrigin: 'https://auth.mosetta.org' };
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const entry = manifest?.publish?.default ?? null;
    const project = typeof entry?.project === 'string' && entry.project.trim()
      ? entry.project.trim()
      : typeof entry?.site === 'string' && entry.site.trim()
        ? entry.site.trim()
        : undefined;
    return { project, authOrigin: authOriginOfCabinet(entry?.cabinet) };
  } catch {
    return { project: undefined, authOrigin: 'https://auth.mosetta.org' };
  }
}

function hasPackageManagerField(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof pkg?.packageManager === 'string' && pkg.packageManager.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * @param {string} root
 * @param {{
 *   provider?: string,
 *   branch?: string,
 *   packageManager?: 'pnpm' | 'npm',
 *   overwrite?: boolean,
 *   quiet?: boolean,
 *   log?: (line: string) => unknown,
 * }} [options]
 */
export async function initCi(root, {
  provider,
  branch = 'main',
  packageManager,
  overwrite = false,
  quiet = false,
  log = quiet ? silentLog : sectionLog('ci'),
} = {}) {
  const scaffold = await loadScaffold();
  if (!provider || !scaffold.CI_PROVIDERS.includes(provider)) {
    throw new Error(`ci init: specify provider (${scaffold.CI_PROVIDERS.join(' or ')}) — e.g. mosetta ci init github`);
  }
  const pm = packageManager === 'npm' || packageManager === 'pnpm' ? packageManager : detectPackageManager(root);
  const existingGitlabCi = provider === 'gitlab' && !overwrite && fs.existsSync(path.join(root, '.gitlab-ci.yml'));
  const hint = readProjectHint(root);
  const generated = new scaffold.CiScaffold().generate({
    provider,
    branch,
    packageManager: pm,
    existingGitlabCi,
    hasPackageManager: hasPackageManagerField(root),
    ...(hint.project ? { project: hint.project } : {}),
    authOrigin: hint.authOrigin,
  });
  const written = new scaffold.ScaffoldWriter().write(root, generated.files, { overwrite });
  log(`Created ${written.created.join(', ')} (${provider}, branch: ${branch}, pm: ${pm}).`);
  if (generated.includeSnippet) {
    log(`Existing .gitlab-ci.yml kept untouched. Add this to your .gitlab-ci.yml:\n\n${generated.includeSnippet.trimEnd()}`);
  }
  log(`Setup MOSETTA_TOKEN:\n${generated.secretInstructions.map((line) => `  ${line}`).join('\n')}`);
  return {
    provider,
    branch,
    packageManager: pm,
    created: written.created,
    absolutePaths: written.absolutePaths,
    tokenUrl: generated.tokenUrl,
    ...(generated.includeSnippet ? { includeSnippet: generated.includeSnippet } : {}),
    secretInstructions: generated.secretInstructions,
  };
}
