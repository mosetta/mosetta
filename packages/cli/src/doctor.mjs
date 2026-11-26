/**
 * @doc mosetta doctor
 *
 * `mosetta doctor [--root <dir>] [--target <name>] [--offline] [--json]` — diagnose local project
 * configuration, Node.js version, publish link, brand/target alignment, saved CLI authentication,
 * installation connectivity, local dev secrets, and build readiness. Never prints secret or token
 * values.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CLOUD_CABINET,
  brandTargetMismatch,
  configDir,
} from './login.mjs';
import { originOf } from './oauthClient.mjs';
import { credentialPath, readCredential } from './oauthCredentials.mjs';

const BRAND_RE = /^[a-z0-9][a-z0-9-]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Parse CLI arguments for `mosetta doctor [--target <name>] [--offline] [--json]`. */
export function parseDoctorArgs(args) {
  let target = 'default';
  let offline = false;
  let json = false;
  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--offline') {
      offline = true;
    } else if (word === '--json') {
      json = true;
    } else if (word === '--target') {
      target = args[i + 1] ?? 'default';
      i += 1;
    } else if (word === '--root') {
      i += 1;
    }
  }
  return { target, offline, json };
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
  target = 'default',
  offline = false,
  fetchImpl = fetch,
  env = process.env,
  dir = configDir(env),
  now = () => Date.now(),
  nodeVersion = process.versions.node,
} = {}) {
  const checks = [];

  // 1. node
  checks.push(checkNodeVersion(nodeVersion));

  // 2. manifest
  let manifest = null;
  const manifestPath = path.join(root, 'mosetta.json');
  if (!fs.existsSync(manifestPath)) {
    checks.push({
      id: 'manifest',
      status: 'fail',
      message: `mosetta.json not found in ${root}`,
      hint: 'Run "mosetta init" or pass --root <project-dir>.',
    });
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        checks.push({
          id: 'manifest',
          status: 'fail',
          message: 'mosetta.json must be a JSON object',
          hint: 'Fix the structure of mosetta.json.',
        });
      } else {
        manifest = parsed;
        if (typeof manifest.brand === 'string' && BRAND_RE.test(manifest.brand)) {
          checks.push({ id: 'manifest', status: 'pass', message: `mosetta.json valid (brand: "${manifest.brand}")` });
        } else {
          checks.push({
            id: 'manifest',
            status: 'fail',
            message: `mosetta.json has missing or invalid "brand" (${JSON.stringify(manifest.brand ?? null)})`,
            hint: 'Set "brand" to a lowercase kebab-case name matching ^[a-z0-9][a-z0-9-]*$.',
          });
        }
      }
    } catch (err) {
      checks.push({
        id: 'manifest',
        status: 'fail',
        message: `mosetta.json is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
        hint: 'Fix JSON syntax errors in mosetta.json.',
      });
    }
  }

  // 3. package
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    checks.push({
      id: 'package',
      status: 'fail',
      message: `package.json not found in ${root}`,
      hint: 'Create package.json with a valid semver "version".',
    });
  } else {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
        checks.push({
          id: 'package',
          status: 'fail',
          message: 'package.json must be a JSON object',
          hint: 'Fix package.json.',
        });
      } else if (typeof pkg.version === 'string' && SEMVER_RE.test(pkg.version)) {
        checks.push({ id: 'package', status: 'pass', message: `package.json valid (version: ${pkg.version})` });
      } else {
        checks.push({
          id: 'package',
          status: 'warn',
          message: `package.json has missing or invalid semver "version" (${JSON.stringify(pkg.version ?? null)})`,
          hint: 'Set a valid semver "version" (for example "0.0.1") in package.json.',
        });
      }
    } catch (err) {
      checks.push({
        id: 'package',
        status: 'fail',
        message: `package.json is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
        hint: 'Fix JSON syntax errors in package.json.',
      });
    }
  }

  // 4. publish
  const entry = manifest?.publish?.[target] && typeof manifest.publish[target] === 'object'
    ? manifest.publish[target]
    : null;
  if (entry) {
    const linkedProject = entry.project ?? entry.site;
    const details = [
      entry.cabinet ? `cabinet: ${entry.cabinet}` : null,
      linkedProject ? `project: ${linkedProject}` : null,
      entry.target ? `target: ${entry.target}` : null,
    ].filter(Boolean).join(', ');
    checks.push({ id: 'publish', status: 'pass', message: `publish.${target} configured (${details || 'present'})` });
  } else {
    checks.push({
      id: 'publish',
      status: 'warn',
      message: `publish.${target} is not configured in mosetta.json`,
      hint: 'Run: mosetta login',
    });
  }

  // 5. brand-match
  if (entry && /^palettes\/([a-z0-9][a-z0-9-]*)$/.test(entry.target ?? '')) {
    const mismatch = brandTargetMismatch(manifest, entry);
    if (mismatch) {
      checks.push({
        id: 'brand-match',
        status: 'fail',
        message: `mosetta.json "brand" ("${mismatch.brand}") does not match publish.${target}.target ("palettes/${mismatch.palette}")`,
        hint: `Set "brand": "${mismatch.palette}" in mosetta.json and rebuild, or create a site named "${mismatch.brand}" (mosetta site create ${mismatch.brand}).`,
      });
    } else if (manifest?.brand) {
      checks.push({
        id: 'brand-match',
        status: 'pass',
        message: `brand "${manifest.brand}" matches publish.${target}.target ("${entry.target}")`,
      });
    }
  }

  // 6. auth
  let cabinetOrigin = null;
  let apiOrigin = null;
  try {
    cabinetOrigin = originOf(entry?.cabinet ?? DEFAULT_CLOUD_CABINET);
  } catch (err) {
    checks.push({
      id: 'auth',
      status: 'fail',
      message: `publish.${target}.cabinet is not a valid origin (${err instanceof Error ? err.message : String(err)})`,
      hint: 'Set publish.<target>.cabinet to an HTTPS origin and run: mosetta login',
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

  // 7. connectivity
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

  // 8. local-secrets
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
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        checks.push({
          id: 'local-secrets',
          status: 'fail',
          message: '.mosetta/secrets.json must be a JSON object',
          hint: 'Fix or recreate .mosetta/secrets.json with `mosetta secret put <NAME> --local`.',
        });
      } else {
        let count = 0;
        for (const entries of Object.values(parsed)) {
          if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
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

  // 9. build
  const modulesPath = path.join(root, 'dist', 'public', 'modules.json');
  if (fs.existsSync(modulesPath)) {
    checks.push({ id: 'build', status: 'pass', message: 'dist/public/modules.json is present' });
  } else {
    checks.push({
      id: 'build',
      status: 'warn',
      message: 'dist/public/modules.json not found',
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
  lines.push(`Summary: ${passed} passed, ${warned} warning(s), ${failed} failed`);
  return lines;
}
