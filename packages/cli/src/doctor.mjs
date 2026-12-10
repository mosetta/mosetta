/**
 * @doc mosetta doctor
 *
 * `mosetta doctor [--root <dir>] [--target <name>] [--offline] [--json]` — diagnose local project
 * configuration, Node.js version, package.json manifest/exports, .gitignore, publish link,
 * package/target alignment, saved CLI authentication, installation connectivity, local dev secrets,
 * and build readiness. Never prints secret or token values.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isValidPackageName } from '@mosetta/runtime/naming';
import {
  DEFAULT_CLOUD_CABINET,
  configDir,
  packageTargetMismatch,
  parsePaletteTarget,
  publishConfigPath,
  publishTargetOf,
  readPublishConfig,
} from './login.mjs';
import { originOf } from './oauthClient.mjs';
import { credentialPath, readCredential } from './oauthCredentials.mjs';
import { runEnvDoctor } from './doctorEnv.mjs';

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const HOST_URL_RE = /(?:https?:\/\/(?:[a-z0-9-]+\.)?|\b)mosetta\.(?:org|dev|link)\b/i;
const FORBIDDEN_MOSETTA_KEYS = new Set([
  'brand',
  'namespace',
  'type',
  'libraries',
  'devLibraries',
  'publish',
  'id',
  'tileHosts',
  'devPages',
]);
const ALLOWED_MOSETTA_KEYS = new Set([
  'title',
  'description',
  'icon',
  'cover',
  'base',
  'internal',
  'permissions',
  'service',
  'workbench',
  'telemetryEvents',
  'excludeLibraries',
  'assetExtensions',
  'buildConfigWasm',
  'source',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function findHostUrl(value) {
  if (typeof value === 'string') return HOST_URL_RE.test(value) ? value : null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findHostUrl(item);
      if (hit) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const v of Object.values(value)) {
      const hit = findHostUrl(v);
      if (hit) return hit;
    }
  }
  return null;
}

function findGitignoreRoot(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    const gitignore = path.join(dir, '.gitignore');
    const gitDir = path.join(dir, '.git');
    if (fs.existsSync(gitignore) || fs.existsSync(gitDir)) {
      return { dir, gitignore, hasGit: fs.existsSync(gitDir) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function gitignoreIgnoresMosetta(content) {
  return content.split(/\r?\n/).some((rawLine) => {
    const line = rawLine.replace(/#.*$/, '').trim();
    return line === '.mosetta' || line === '.mosetta/' || line === '/.mosetta' || line === '/.mosetta/' || line === '.mosetta/**';
  });
}

/** Parse CLI arguments for `mosetta doctor [--env <url>] [--target <name>] [--offline] [--json]`. */
export function parseDoctorArgs(args) {
  let target = 'default';
  let offline = false;
  let json = false;
  let envUrl;
  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--offline') {
      offline = true;
    } else if (word === '--json') {
      json = true;
    } else if (word === '--env') {
      envUrl = args[i + 1];
      i += 1;
    } else if (word === '--target') {
      target = args[i + 1] ?? 'default';
      i += 1;
    } else if (word === '--root') {
      i += 1;
    }
  }
  return { target, offline, json, envUrl };
}

function checkNodeVersion(nodeVersion) {
  const clean = String(nodeVersion ?? '').replace(/^v/, '');
  const match = /^(\d+)\.(\d+)/.exec(clean);
  if (!match) {
    return {
      id: 'node',
      status: 'fail',
      message: `Unable to parse Node.js version "${nodeVersion}"`,
      hint: 'Install Node.js 22.15.0 or newer.',
    };
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  if (major > 22 || (major === 22 && minor >= 15)) {
    return { id: 'node', status: 'pass', message: `Node.js v${clean} (>= 22.15.0)` };
  }
  return {
    id: 'node',
    status: 'fail',
    message: `Node.js v${clean} is below the required 22.15.0`,
    hint: 'Upgrade to Node.js 22.15+ (or Node 24 LTS).',
  };
}

function validatePackageJsonCheck(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return {
      pkg: null,
      check: {
        id: 'package',
        status: 'fail',
        message: `package.json not found in ${root}`,
        hint: 'Run "mosetta init" or create package.json with name, version, exports, and mosetta.',
      },
    };
  }

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return {
      pkg: null,
      check: {
        id: 'package',
        status: 'fail',
        message: `package.json is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
        hint: 'Fix JSON syntax errors in package.json.',
      },
    };
  }

  if (!isPlainObject(pkg)) {
    return {
      pkg: null,
      check: {
        id: 'package',
        status: 'fail',
        message: 'package.json must be a JSON object',
        hint: 'Fix package.json.',
      },
    };
  }

  if (typeof pkg.name !== 'string' || !isValidPackageName(pkg.name)) {
    return {
      pkg,
      check: {
        id: 'package',
        status: 'fail',
        message: `package.json has missing or invalid npm package "name" (${JSON.stringify(pkg.name ?? null)})`,
        hint: 'Set "name" to a valid lowercase npm package name (e.g. "@acme/my-palette" or "my-palette").',
      },
    };
  }

  for (const forbiddenTop of ['brand', 'libraries', 'devLibraries', 'publish']) {
    if (Object.hasOwn(pkg, forbiddenTop)) {
      return {
        pkg,
        check: {
          id: 'package',
          status: 'fail',
          message: `package.json contains forbidden legacy field "${forbiddenTop}"`,
          hint: 'Remove legacy manifest fields from package.json; move publish settings to .mosetta/publish.json.',
        },
      };
    }
  }

  if (pkg.exports !== undefined) {
    if (!isPlainObject(pkg.exports)) {
      return {
        pkg,
        check: {
          id: 'package',
          status: 'fail',
          message: 'package.json "exports" must be a plain JSON object',
          hint: 'Declare tiles in package.json#exports.',
        },
      };
    }
    if (Object.hasOwn(pkg.exports, '.') && typeof pkg.exports['.'] !== 'string') {
      return {
        pkg,
        check: {
          id: 'package',
          status: 'fail',
          message: 'package.json exports["."] must be a string entrypoint when present',
          hint: 'Set exports["."] to a string module path.',
        },
      };
    }
  }

  if (pkg.mosetta !== undefined) {
    if (!isPlainObject(pkg.mosetta)) {
      return {
        pkg,
        check: {
          id: 'package',
          status: 'fail',
          message: 'package.json "mosetta" must be a plain JSON object',
          hint: 'Set package.json#mosetta to an object.',
        },
      };
    }
    for (const key of Object.keys(pkg.mosetta)) {
      if (FORBIDDEN_MOSETTA_KEYS.has(key)) {
        return {
          pkg,
          check: {
            id: 'package',
            status: 'fail',
            message: `package.json#mosetta contains forbidden legacy key "${key}"`,
            hint: `Remove "${key}" from package.json#mosetta.`,
          },
        };
      }
      if (!ALLOWED_MOSETTA_KEYS.has(key)) {
        return {
          pkg,
          check: {
            id: 'package',
            status: 'fail',
            message: `package.json#mosetta contains unknown key "${key}"`,
            hint: `Remove unknown key "${key}" from package.json#mosetta.`,
          },
        };
      }
    }
    const hostHit = findHostUrl(pkg.mosetta);
    if (hostHit) {
      return {
        pkg,
        check: {
          id: 'package',
          status: 'fail',
          message: `package.json#mosetta contains forbidden Mosetta host URL (${hostHit})`,
          hint: 'Move host origins to .mosetta/publish.json.',
        },
      };
    }
  }

  const metaHostHit = findHostUrl(pkg.homepage) ?? findHostUrl(pkg.repository);
  if (metaHostHit) {
    return {
      pkg,
      check: {
        id: 'package',
        status: 'fail',
        message: `package.json contains forbidden Mosetta host URL (${metaHostHit})`,
        hint: 'Remove Mosetta host URLs from package.json.',
      },
    };
  }

  if (typeof pkg.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    return {
      pkg,
      check: {
        id: 'package',
        status: 'warn',
        message: `package.json has missing or invalid semver "version" (${JSON.stringify(pkg.version ?? null)})`,
        hint: 'Set a valid semver "version" (for example "0.0.1") in package.json.',
      },
    };
  }

  return {
    pkg,
    check: { id: 'package', status: 'pass', message: `package.json valid (${pkg.name}@${pkg.version})` },
  };
}

async function probeWellKnown(origin, fetchImpl) {
  const url = `${origin}/.well-known/oauth-protected-resource/mcp`;
  try {
    const res = await fetchImpl(url, {
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) return { ok: true, origin };
    return { ok: false, origin, reason: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, origin, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Run all diagnostic checks for a Mosetta project at `root`.
 */
export async function runDoctor(root, {
  envUrl,
  target = 'default',
  offline = false,
  fetchImpl = fetch,
  env = process.env,
  dir = configDir(env),
  now = () => Date.now(),
  nodeVersion = process.versions.node,
  token,
  skipStoredToken,
} = {}) {
  if (envUrl) {
    return await runEnvDoctor(envUrl, { fetchImpl, env, dir, token, skipStoredToken });
  }
  const checks = [];

  // 1. node
  checks.push(checkNodeVersion(nodeVersion));

  // 2. legacy manifest rejection (mosetta.json is abolished)
  const legacyManifestPath = path.join(root, 'mosetta.json');
  if (fs.existsSync(legacyManifestPath)) {
    checks.push({
      id: 'legacy-manifest',
      status: 'fail',
      message: `Legacy mosetta.json found in ${root} — abolished by package-native palettes`,
      hint: 'Migrate tile declarations to package.json#exports + package.json#mosetta, move publish targets to .mosetta/publish.json, and delete mosetta.json.',
    });
  }

  // 3. package
  const pkgResult = validatePackageJsonCheck(root);
  const pkg = pkgResult.pkg;
  checks.push(pkgResult.check);

  // 4. gitignore (.mosetta/ should be ignored when git or .mosetta/ is present)
  const gitInfo = findGitignoreRoot(root);
  const hasMosettaDir = fs.existsSync(path.join(root, '.mosetta'));
  if (gitInfo?.hasGit || hasMosettaDir) {
    const gitignoreFile = gitInfo?.gitignore ?? path.join(root, '.gitignore');
    if (!fs.existsSync(gitignoreFile)) {
      checks.push({
        id: 'gitignore',
        status: 'warn',
        message: '.gitignore is missing and does not ignore .mosetta/',
        hint: 'Create .gitignore with ".mosetta/" so local publish targets and secrets are never committed.',
      });
    } else {
      const gitignoreText = fs.readFileSync(gitignoreFile, 'utf8');
      if (gitignoreIgnoresMosetta(gitignoreText)) {
        checks.push({ id: 'gitignore', status: 'pass', message: '.gitignore ignores .mosetta/' });
      } else {
        checks.push({
          id: 'gitignore',
          status: 'warn',
          message: '.gitignore does not list .mosetta/',
          hint: 'Add ".mosetta/" to .gitignore so local publish targets and secrets are never committed.',
        });
      }
    }
  }

  // 5. publish (.mosetta/publish.json + MOSETTA_* env)
  let entry = null;
  let publishError = null;
  let hasConfiguredPublish = false;
  try {
    const fileState = readPublishConfig(root);
    const fileEntry = fileState.config.targets?.[target] ?? null;
    const resolved = publishTargetOf(root, target, { env, defaultToCloud: true });
    const hasEnvConfig = Boolean(env.MOSETTA_CABINET || env.MOSETTA_API || env.MOSETTA_TARGET || env.MOSETTA_PROJECT);
    if (fileEntry || hasEnvConfig) {
      hasConfiguredPublish = true;
      entry = resolved;
    } else {
      entry = resolved;
    }
  } catch (err) {
    publishError = err instanceof Error ? err.message : String(err);
  }

  if (publishError) {
    checks.push({
      id: 'publish',
      status: 'fail',
      message: publishError,
      hint: `Fix ${publishConfigPath(root)} or run: mosetta link`,
    });
  } else if (hasConfiguredPublish && entry) {
    const linkedProject = entry.project ?? entry.site;
    const details = [
      entry.cabinet ? `cabinet: ${entry.cabinet}` : null,
      linkedProject ? `project: ${linkedProject}` : null,
      entry.target ? `target: ${entry.target}` : null,
    ].filter(Boolean).join(', ');
    checks.push({ id: 'publish', status: 'pass', message: `publish targets.${target} configured (${details || 'present'})` });
  } else {
    checks.push({
      id: 'publish',
      status: 'warn',
      message: `targets.${target} is not configured in .mosetta/publish.json`,
      hint: 'Run: mosetta link (or mosetta login)',
    });
  }

  // 6. package-match
  if (entry && parsePaletteTarget(entry.target)) {
    const mismatch = packageTargetMismatch(pkg, entry);
    if (mismatch) {
      checks.push({
        id: 'package-match',
        status: 'fail',
        message: `package.json "name" ("${mismatch.packageName}") does not match targets.${target}.target ("palettes/${mismatch.palette}")`,
        hint: `Run "mosetta link --target-path palettes/${mismatch.packageName}" or update package.json "name" to "${mismatch.palette}".`,
      });
    } else if (pkg?.name) {
      checks.push({
        id: 'package-match',
        status: 'pass',
        message: `package "${pkg.name}" matches targets.${target}.target ("${entry.target}")`,
      });
    }
  }

  // 7. auth
  let cabinetOrigin = null;
  let apiOrigin = null;
  try {
    cabinetOrigin = originOf(entry?.cabinet ?? DEFAULT_CLOUD_CABINET);
  } catch (err) {
    checks.push({
      id: 'auth',
      status: 'fail',
      message: `targets.${target}.cabinet is not a valid origin (${err instanceof Error ? err.message : String(err)})`,
      hint: 'Set targets.<target>.cabinet to an HTTPS origin and run: mosetta login',
    });
  }
  if (entry?.api) {
    try {
      apiOrigin = originOf(entry.api);
    } catch {
      apiOrigin = null;
    }
  }

  if (cabinetOrigin) {
    if (env.MOSETTA_TOKEN) {
      checks.push({
        id: 'auth',
        status: 'pass',
        message: `MOSETTA_TOKEN environment variable is set for ${cabinetOrigin}`,
      });
    } else {
      let record = null;
      let credError = null;
      try {
        record = readCredential(credentialPath(dir, cabinetOrigin));
      } catch (err) {
        credError = err instanceof Error ? err.message : String(err);
      }
      if (credError) {
        checks.push({
          id: 'auth',
          status: 'fail',
          message: `saved credential for ${cabinetOrigin} could not be read (${credError})`,
          hint: 'Run: mosetta logout && mosetta login',
        });
      } else if (!record) {
        checks.push({
          id: 'auth',
          status: 'warn',
          message: `not signed in to ${cabinetOrigin}`,
          hint: 'Run: mosetta login',
        });
      } else if (record.state === 'uncertain') {
        checks.push({
          id: 'auth',
          status: 'fail',
          message: `credential for ${cabinetOrigin} needs re-login`,
          hint: 'Run: mosetta logout && mosetta login',
        });
      } else if (typeof record.sessionExpiresAt === 'number' && record.sessionExpiresAt <= now()) {
        checks.push({
          id: 'auth',
          status: 'fail',
          message: `session expired for ${cabinetOrigin}`,
          hint: 'Run: mosetta login',
        });
      } else if (apiOrigin && (!Array.isArray(record.destinations) || !record.destinations.includes(apiOrigin))) {
        checks.push({
          id: 'auth',
          status: 'fail',
          message: `API origin ${apiOrigin} is not pinned in saved credential for ${cabinetOrigin}`,
          hint: 'Run: mosetta login',
        });
      } else {
        const expDate = typeof record.sessionExpiresAt === 'number'
          ? new Date(record.sessionExpiresAt).toISOString().slice(0, 10)
          : 'unknown';
        checks.push({
          id: 'auth',
          status: 'pass',
          message: `signed in to ${cabinetOrigin} (session valid until ${expDate})`,
        });
      }
    }
  }

  // 8. connectivity
  if (!offline && cabinetOrigin) {
    const originsToProbe = [cabinetOrigin];
    if (apiOrigin && apiOrigin !== cabinetOrigin) {
      originsToProbe.push(apiOrigin);
    }
    const results = await Promise.all(originsToProbe.map((origin) => probeWellKnown(origin, fetchImpl)));
    const failures = results.filter((r) => !r.ok);
    if (failures.length === 0) {
      checks.push({
        id: 'connectivity',
        status: 'pass',
        message: `reachable (${originsToProbe.join(', ')})`,
      });
    } else {
      checks.push({
        id: 'connectivity',
        status: 'fail',
        message: `unreachable: ${failures.map((f) => `${f.origin} (${f.reason})`).join('; ')}`,
        hint: 'Verify network access and installation URLs, or pass --offline to skip connectivity checks.',
      });
    }
  }

  // 9. local-secrets
  const localSecretsPath = path.join(root, '.mosetta', 'secrets.json');
  if (!fs.existsSync(localSecretsPath)) {
    checks.push({
      id: 'local-secrets',
      status: 'pass',
      message: 'none configured (.mosetta/secrets.json not present)',
    });
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(localSecretsPath, 'utf8'));
      if (!isPlainObject(parsed)) {
        checks.push({
          id: 'local-secrets',
          status: 'fail',
          message: '.mosetta/secrets.json must be a JSON object',
          hint: 'Fix or recreate .mosetta/secrets.json with `mosetta secret put <NAME> --local`.',
        });
      } else {
        let count = 0;
        for (const entries of Object.values(parsed)) {
          if (isPlainObject(entries)) {
            count += Object.keys(entries).length;
          }
        }
        checks.push({
          id: 'local-secrets',
          status: 'pass',
          message: `${count} local secret(s) configured in .mosetta/secrets.json`,
        });
      }
    } catch (err) {
      checks.push({
        id: 'local-secrets',
        status: 'fail',
        message: `.mosetta/secrets.json is malformed JSON (${err instanceof Error ? err.message : String(err)})`,
        hint: 'Fix JSON syntax in .mosetta/secrets.json.',
      });
    }
  }

  // 10. build
  const indexPath = path.join(root, 'dist', 'public', 'index.json');
  if (fs.existsSync(indexPath)) {
    checks.push({ id: 'build', status: 'pass', message: 'dist/public/index.json is present' });
  } else {
    checks.push({
      id: 'build',
      status: 'warn',
      message: 'dist/public/index.json not found',
      hint: 'Run: mosetta build',
    });
  }

  return {
    ok: checks.every((check) => check.status !== 'fail'),
    target,
    checks,
  };
}

/** Format a doctor report into human-readable CLI lines. */
export function doctorLinesOf(report) {
  const tags = { pass: '[OK]', warn: '[WARN]', fail: '[FAIL]' };
  const lines = [];
  for (const check of report.checks) {
    lines.push(`${tags[check.status] ?? '[INFO]'} ${check.id}: ${check.message}`);
    if (check.hint) {
      lines.push(`       -> ${check.hint}`);
    }
  }
  const passed = report.checks.filter((c) => c.status === 'pass').length;
  const warned = report.checks.filter((c) => c.status === 'warn').length;
  const failed = report.checks.filter((c) => c.status === 'fail').length;
  if (report.readiness) {
    lines.push(`Verdict: ${report.readiness.toUpperCase()} (${report.env})`);
  }
  lines.push(`Summary: ${passed} passed, ${warned} warning(s), ${failed} failed`);
  return lines;
}
