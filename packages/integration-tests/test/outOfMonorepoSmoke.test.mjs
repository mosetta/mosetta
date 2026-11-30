// Out-of-monorepo tarball smoke test (P0.2).
// Packs every @mosetta/* package in the external developer dependency closure into npm tarballs
// (`pnpm pack`), installs them into a clean directory under os.tmpdir() outside the monorepo, and
// runs the full real CLI journey: `mosetta init` -> `pnpm install` -> `mosetta build` (with
// typecheck) -> `mosetta dev` -> SSR `/` -> 401 `/workbench` guide -> local developer login ->
// `POST /__mosetta_dev__/tiles` -> live rebuild + new SQLite server action -> clean shutdown ->
// `mosetta eject workbench`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..');
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');

const CLOSURE_ROOTS = [
  '@mosetta/cli',
  '@mosetta/react',
  '@mosetta/settings',
  '@mosetta/server-action',
  '@mosetta/editor',
];

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function collectWorkspaceClosure(roots) {
  const byName = new Map();
  for (const entry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(PACKAGES_DIR, entry.name);
    const pkgPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    byName.set(manifest.name, {
      name: manifest.name,
      dir: pkgDir,
      private: Boolean(manifest.private),
      deps: Object.keys(manifest.dependencies ?? {}).filter((dep) => dep.startsWith('@mosetta/')),
    });
  }

  const closure = new Map();
  const queue = [...roots];
  while (queue.length > 0) {
    const name = queue.shift();
    if (closure.has(name)) continue;
    const info = byName.get(name);
    if (!info) throw new Error(`Missing workspace package in closure: ${name}`);
    closure.set(name, info);
    for (const dep of info.deps) queue.push(dep);
  }
  return closure;
}

async function runCmd(cmd, args, { cwd, env = process.env, timeout = 120_000 } = {}) {
  try {
    return await execFileAsync(cmd, args, {
      cwd,
      env,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    const stdout = error.stdout ? `\n--- stdout ---\n${error.stdout}` : '';
    const stderr = error.stderr ? `\n--- stderr ---\n${error.stderr}` : '';
    throw new Error(`Command failed: ${cmd} ${args.join(' ')} (cwd=${cwd})${stdout}${stderr}`, { cause: error });
  }
}

async function packTarballs(closure, tarballsDir) {
  const tarballByName = new Map();
  const list = [...closure.values()];
  const concurrency = 6;

  for (let i = 0; i < list.length; i += concurrency) {
    const batch = list.slice(i, i + concurrency);
    await Promise.all(batch.map(async (pkg) => {
      const { stdout } = await runCmd(
        'pnpm',
        ['pack', '--pack-destination', tarballsDir],
        { cwd: pkg.dir },
      );
      const lines = stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const tgzPath = lines[lines.length - 1];
      if (!tgzPath || !fs.existsSync(tgzPath)) {
        throw new Error(`pnpm pack did not emit a tarball path for ${pkg.name}: ${stdout}`);
      }
      tarballByName.set(pkg.name, tgzPath);
    }));
  }

  return tarballByName;
}

async function pollUntil(check, { timeoutMs = 45_000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

function extractCookieHeader(response) {
  const raw = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  return raw.map((header) => header.split(';')[0]).filter(Boolean).join('; ');
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('out-of-monorepo npm tarball smoke test (P0.2)', () => {
  it('installs packed @mosetta/* tarballs outside the monorepo and completes init -> build -> dev -> workbench -> tile creation -> eject', async () => {
    const closure = collectWorkspaceClosure(CLOSURE_ROOTS);
    const privatePackages = [...closure.values()].filter((pkg) => pkg.private).map((pkg) => pkg.name);
    expect(privatePackages).toEqual([]);

    const workDir = makeTempDir('mosetta-ext-smoke-');
    const tarballsDir = path.join(workDir, 'tarballs');
    fs.mkdirSync(tarballsDir, { recursive: true });
    const tarballByName = await packTarballs(closure, tarballsDir);

    const overrides = Object.fromEntries(
      [...tarballByName.entries()].map(([name, tgzPath]) => [name, `file:${tgzPath}`]),
    );
    const workspaceYaml = [
      'packages:',
      '  - "."',
      'overrides:',
      ...Object.entries(overrides).map(([name, ref]) => `  ${JSON.stringify(name)}: ${JSON.stringify(ref)}`),
      '',
    ].join('\n');
    // Keep external test isolated from any parent workspace resolution
    const pnpmEnv = {
      ...process.env,
      npm_config_prefer_offline: 'true',
    };

    // 1. Install @mosetta/cli tarball into a clean runner dir and execute `mosetta init`
    const cliRunnerDir = path.join(workDir, 'cli-runner');
    fs.mkdirSync(cliRunnerDir, { recursive: true });
    fs.writeFileSync(path.join(cliRunnerDir, 'pnpm-workspace.yaml'), workspaceYaml);
    fs.writeFileSync(path.join(cliRunnerDir, 'package.json'), `${JSON.stringify({
      name: 'mosetta-cli-runner',
      version: '0.0.0',
      private: true,
      dependencies: {
        '@mosetta/cli': `file:${tarballByName.get('@mosetta/cli')}`,
      },
      pnpm: { overrides },
    }, null, 2)}\n`);

    await runCmd('pnpm', ['install', '--no-frozen-lockfile', '--ignore-scripts'], {
      cwd: cliRunnerDir,
      env: pnpmEnv,
      timeout: 120_000,
    });

    const runnerBin = path.join(cliRunnerDir, 'node_modules', '.bin', 'mosetta');
    const appDir = path.join(workDir, 'my-app');
    await runCmd(runnerBin, ['init', 'my-app', '--template', 'starter', '--yes'], {
      cwd: workDir,
      env: pnpmEnv,
    });
    expect(fs.existsSync(path.join(appDir, 'mosetta.json'))).toBe(true);
    expect(fs.existsSync(path.join(appDir, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(appDir, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(appDir, 'AGENTS.md'))).toBe(true);

    // 2. Point the generated project's @mosetta/* dependencies at the packed tarballs and install
    const appPkgPath = path.join(appDir, 'package.json');
    const appPkg = JSON.parse(fs.readFileSync(appPkgPath, 'utf8'));
    for (const section of ['dependencies', 'devDependencies']) {
      if (!appPkg[section]) continue;
      for (const depName of Object.keys(appPkg[section])) {
        if (tarballByName.has(depName)) {
          appPkg[section][depName] = `file:${tarballByName.get(depName)}`;
        }
      }
    }
    appPkg.pnpm = { ...(appPkg.pnpm ?? {}), overrides };
    fs.writeFileSync(appPkgPath, `${JSON.stringify(appPkg, null, 2)}\n`);
    fs.writeFileSync(path.join(appDir, 'pnpm-workspace.yaml'), workspaceYaml);

    await runCmd('pnpm', ['install', '--no-frozen-lockfile', '--ignore-scripts'], {
      cwd: appDir,
      env: pnpmEnv,
      timeout: 120_000,
    });

    const appMosettaBin = path.join(appDir, 'node_modules', '.bin', 'mosetta');

    // 3. Run full production build (including TypeScript typecheck!)
    await runCmd(appMosettaBin, ['build'], {
      cwd: appDir,
      env: pnpmEnv,
      timeout: 120_000,
    });
    expect(fs.existsSync(path.join(appDir, 'dist', 'public', 'modules.json'))).toBe(true);

    // 4. Start `mosetta dev` on an ephemeral port and verify the live developer journey
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const devLogs = [];
    const devChild = spawn(appMosettaBin, ['dev', '--port', String(port), '--no-typecheck'], {
      cwd: appDir,
      env: pnpmEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    devChild.stdout.on('data', (chunk) => devLogs.push(chunk.toString('utf8')));
    devChild.stderr.on('data', (chunk) => devLogs.push(chunk.toString('utf8')));

    try {
      await pollUntil(async () => {
        if (devChild.exitCode !== null) {
          throw new Error(`mosetta dev exited early (${devChild.exitCode}):\n${devLogs.join('')}`);
        }
        const res = await fetch(`${origin}/__mosetta_ping__`);
        return res.status === 204;
      }, { timeoutMs: 60_000, label: 'mosetta dev ping' });

      // 4a. SSR `/` renders starter Hero + Counter
      const homeRes = await fetch(`${origin}/`);
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain('Welcome to my-app');
      expect(homeHtml).toContain('Clicks');
      expect(homeHtml).toContain('"ssrRendered":true');

      // 4b. Unauthenticated `/workbench` returns friendly 401 HTML guide
      const unauthWbRes = await fetch(`${origin}/workbench`, {
        headers: { accept: 'text/html' },
      });
      expect(unauthWbRes.status).toBe(401);
      const guideHtml = await unauthWbRes.text();
      expect(guideHtml).toContain('developer-login.url');
      expect(guideHtml).toContain('mosetta dev --open');

      // 4c. Sign in using the one-time developer-login.url -> `/workbench` renders 200
      const loginUrlPath = path.join(appDir, '.mosetta', 'content-profile', 'developer-login.url');
      const loginUrl = fs.readFileSync(loginUrlPath, 'utf8').trim();
      const loginRes = await fetch(loginUrl, { redirect: 'manual' });
      expect(loginRes.status).toBe(303);
      const cookie = extractCookieHeader(loginRes);
      expect(cookie).toBeTruthy();

      const authWbRes = await fetch(`${origin}/workbench`, {
        headers: { accept: 'text/html', cookie },
      });
      expect(authWbRes.status).toBe(200);

      // 4d. Create a full-stack tile via dev UI endpoint `POST /__mosetta_dev__/tiles`
      const createTileRes = await fetch(`${origin}/__mosetta_dev__/tiles`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          origin,
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'pricingCard', server: true }),
      });
      expect(createTileRes.status).toBe(201);
      const createdTile = await createTileRes.json();
      expect(createdTile.ok).toBe(true);
      expect(createdTile.files).toEqual(expect.arrayContaining([
        'tiles/pricingCard/pricingCard.component.tsx',
        'tiles/pricingCard/pricingCard.server.ts',
      ]));

      // 4e. Wait for live rebuild and invoke the newly created SQLite server action
      await pollUntil(async () => {
        const modsRes = await fetch(`${origin}/modules.json`);
        if (!modsRes.ok) return false;
        const catalog = await modsRes.json();
        return Array.isArray(catalog)
          && catalog.some((entry) => entry?.id === '_ns_my-app_t_component_n_pricingCard_v_0_0_1');
      }, { timeoutMs: 60_000, label: 'live rebuild of pricingCard' });

      const actionRes = await fetch(`${origin}/api/server-action/_ns_my-app_t_server_n_pricingCard_v_0_0_1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'pro', delta: 5 }),
      });
      expect(actionRes.status).toBe(200);
      expect(await actionRes.json()).toEqual({ key: 'pro', total: 5 });

      // 4f. Graceful shutdown via SIGINT removes lock & one-time login file
      const exited = new Promise((resolve) => devChild.once('exit', (code, signal) => resolve({ code, signal })));
      devChild.kill('SIGINT');
      const exitInfo = await exited;
      expect(exitInfo.code).toBe(0);
      expect(fs.existsSync(path.join(appDir, '.mosetta', 'content-profile', 'writer.lock'))).toBe(false);
      expect(fs.existsSync(loginUrlPath)).toBe(false);
    } finally {
      if (devChild.exitCode === null) {
        devChild.kill('SIGKILL');
      }
    }

    // 5. Eject editable workbench from the external installed binary
    await runCmd(appMosettaBin, ['eject', 'workbench'], {
      cwd: appDir,
      env: pnpmEnv,
    });
    const wbMeta = JSON.parse(fs.readFileSync(path.join(appDir, 'pages', 'workbench', 'page.json'), 'utf8'));
    expect(wbMeta).toMatchObject({ scopeId: 'common', locked: false, live: 1 });
  }, 240_000);
});
