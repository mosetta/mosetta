// Out-of-monorepo tarball smoke test (P0.2 / PM-0120).
// Packs every @mosetta/* package in the thin external developer dependency closure into npm tarballs
// (`pnpm pack`, without `@mosetta/editor`), installs them into a clean directory under os.tmpdir()
// outside the monorepo, and runs the full real CLI journey: `mosetta init` -> `pnpm install` ->
// `mosetta build` (with typecheck) -> starter Vitest suite -> `mosetta add tile --server` (its
// starter test joins the suite) -> build again -> `mosetta dev` offline palette sandbox (no login) ->
// SSR stage render -> live rebuild + SQLite server action -> clean shutdown -> `mosetta eject workbench`.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { readThreeTierCatalogFromDir, releaseManifestKeyOf } from './helpers/threeTierFixture.mjs';

const execFileAsync = promisify(execFile);
const PNPM = (() => {
  try {
    execFileSync('pnpm', ['--version'], { stdio: 'ignore' });
    return { cmd: 'pnpm', prefix: [] };
  } catch {
    return { cmd: 'corepack', prefix: ['pnpm@9.15.9'] };
  }
})();
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..');
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');

const CLOSURE_ROOTS = [
  '@mosetta/cli',
  '@mosetta/react',
  '@mosetta/settings',
  '@mosetta/server-action',
  '@mosetta/testing',
];

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function collectWorkspaceClosure(roots) {
  const byName = new Map();
  const packages = fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => path.join(PACKAGES_DIR, entry.name));
  for (const pkgDir of packages) {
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
        PNPM.cmd,
        [...PNPM.prefix, 'pack', '--pack-destination', tarballsDir],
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

async function isExpectedDevServerReady({
  origin,
  appName,
  devChild,
  devLogs,
  loginUrlPath,
  lockPath,
}) {
  if (devChild.exitCode !== null) {
    const output = devLogs.join('');
    if (/port \d+ is taken|EADDRINUSE/i.test(output)) {
      return 'retry';
    }
    throw new Error(`mosetta dev exited early (${devChild.exitCode}):\n${output}`);
  }
  const output = devLogs.join('');
  if (!output.includes(`dev: ${origin}`)) return false;
  if (!fs.existsSync(loginUrlPath) || !fs.existsSync(lockPath)) return false;
  try {
    const loginUrl = fs.readFileSync(loginUrlPath, 'utf8').trim();
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!loginUrl.startsWith(`${origin}/__mosetta__/dev/session?`) || lock.pid !== devChild.pid) {
      return false;
    }
  } catch {
    return false;
  }
  const ping = await fetch(`${origin}/__mosetta_ping__`);
  if (ping.status !== 204) return false;
  const idxRes = await fetch(`${origin}/index.json`);
  if (!idxRes.ok) return false;
  const index = await idxRes.json().catch(() => null);
  return Boolean(index?.palettes?.[appName]?.latest);
}

async function startDevServerVerified({ appMosettaBin, appDir, appName, pnpmEnv }) {
  const loginUrlPath = path.join(appDir, '.mosetta', 'content-profile', 'developer-login.url');
  const lockPath = path.join(appDir, '.mosetta', 'content-profile', 'writer.lock');
  const maxAttempts = 5;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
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
      const outcome = await pollUntil(() => isExpectedDevServerReady({
        origin,
        appName,
        devChild,
        devLogs,
        loginUrlPath,
        lockPath,
      }), { timeoutMs: 60_000, label: `mosetta dev readiness (attempt ${attempt})` });
      if (outcome === 'retry') {
        if (devChild.exitCode === null) devChild.kill('SIGKILL');
        continue;
      }
      return { port, origin, devChild, devLogs, loginUrlPath, lockPath };
    } catch (error) {
      lastError = error;
      if (devChild.exitCode === null) devChild.kill('SIGKILL');
    }
  }
  throw lastError ?? new Error('Failed to start verified mosetta dev server');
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
      [...tarballByName.entries()].map(([name, tgzPath]) => [name, `file:../tarballs/${path.basename(tgzPath)}`]),
    );
    const workspaceYaml = [
      'packages:',
      '  - "."',
      'overrides:',
      ...Object.entries(overrides).map(([name, ref]) => `  ${JSON.stringify(name)}: ${JSON.stringify(ref)}`),
      '',
    ].join('\n');
    // Keep external test isolated from any parent workspace resolution. The dev server gets the CPU
    // budget of the public CI: on a loaded machine the first SSR of a cold isolate spends more than
    // the default, and its 502 would say nothing about this journey.
    const pnpmEnv = {
      ...process.env,
      npm_config_prefer_offline: 'true',
      MOSETTA_DEV_MAX_CPU_MS: '250',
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
        '@mosetta/cli': `file:../tarballs/${path.basename(tarballByName.get('@mosetta/cli'))}`,
      },
      pnpm: { overrides },
    }, null, 2)}\n`);

    await runCmd(PNPM.cmd, [...PNPM.prefix, 'install', '--no-frozen-lockfile', '--ignore-scripts'], {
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
    expect(fs.existsSync(path.join(appDir, 'mosetta.json'))).toBe(false);
    expect(fs.existsSync(path.join(appDir, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(appDir, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(appDir, 'AGENTS.md'))).toBe(true);
    // Thin scaffold: no @mosetta/editor in devDependencies and no local pages/workbench/
    const scaffoldedPkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    expect(scaffoldedPkg.devDependencies?.['@mosetta/editor']).toBeUndefined();
    expect(fs.existsSync(path.join(appDir, 'pages', 'workbench'))).toBe(false);
    expect(scaffoldedPkg.pnpm?.onlyBuiltDependencies).toBeUndefined();
    const scaffoldedWorkspace = fs.readFileSync(path.join(appDir, 'pnpm-workspace.yaml'), 'utf8');
    expect(scaffoldedWorkspace).toContain('packages:');
    expect(scaffoldedWorkspace).toContain('onlyBuiltDependencies:\n  - esbuild');
    expect(scaffoldedWorkspace).toContain('allowBuilds:\n  esbuild: true');

    // 2. Point the generated project's @mosetta/* dependencies at the packed tarballs and install
    const appPkgPath = path.join(appDir, 'package.json');
    const appPkg = JSON.parse(fs.readFileSync(appPkgPath, 'utf8'));
    for (const section of ['dependencies', 'devDependencies']) {
      if (!appPkg[section]) continue;
      for (const depName of Object.keys(appPkg[section])) {
        if (tarballByName.has(depName)) {
          appPkg[section][depName] = `file:../tarballs/${path.basename(tarballByName.get(depName))}`;
        }
      }
    }
    appPkg.pnpm = { ...(appPkg.pnpm ?? {}), overrides };
    fs.writeFileSync(appPkgPath, `${JSON.stringify(appPkg, null, 2)}\n`);
    fs.writeFileSync(path.join(appDir, 'pnpm-workspace.yaml'), workspaceYaml);

    await runCmd(PNPM.cmd, [...PNPM.prefix, 'install', '--no-frozen-lockfile', '--ignore-scripts'], {
      cwd: appDir,
      env: pnpmEnv,
      timeout: 120_000,
    });

    const appMosettaBin = path.join(appDir, 'node_modules', '.bin', 'mosetta');

    // 3. Run full production build (including TypeScript typecheck!) and generated Vitest suite
    await runCmd(appMosettaBin, ['build'], {
      cwd: appDir,
      env: pnpmEnv,
      timeout: 120_000,
    });
    expect(fs.existsSync(path.join(appDir, 'dist', 'public', 'index.json'))).toBe(true);

    const appVitestBin = path.join(appDir, 'node_modules', '.bin', 'vitest');
    const testRun = await runCmd(appVitestBin, ['run'], {
      cwd: appDir,
      env: pnpmEnv,
      timeout: 120_000,
    });
    expect(testRun.stdout).toContain('2 passed');

    // 3a. `mosetta add tile` comes with a starter test the same suite runs at once, and says what is next
    const addRun = await runCmd(appMosettaBin, ['add', 'tile', 'sampleCard', '--server'], {
      cwd: appDir,
      env: pnpmEnv,
      timeout: 120_000,
    });
    expect(fs.existsSync(path.join(appDir, 'tests', 'sampleCard.test.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(appDir, 'tests', 'sampleCard.test.ts'), 'utf8')).toContain("from '@mosetta/testing'");
    expect(addRun.stdout).toContain('pages/home/page.json');
    expect(addRun.stdout).toContain("import { z } from '@mosetta/settings'");
    expect(addRun.stdout).toContain('pnpm test  # runs tests/sampleCard.test.ts');

    await runCmd(appMosettaBin, ['build'], { cwd: appDir, env: pnpmEnv, timeout: 120_000 });
    const testRunWithTile = await runCmd(appVitestBin, ['run'], { cwd: appDir, env: pnpmEnv, timeout: 120_000 });
    expect(testRunWithTile.stdout).toContain('4 passed');
    const appCatalog = readThreeTierCatalogFromDir(path.join(appDir, 'dist', 'public'));
    expect(appCatalog.some((entry) => entry?.id === 'my-app@0.0.1/sampleCard/component')).toBe(true);

    // 3a'. a project with no tile of its own is refused, not built into an empty dist/
    const emptyDir = path.join(workDir, 'empty-app');
    fs.mkdirSync(emptyDir);
    fs.writeFileSync(path.join(emptyDir, 'package.json'), JSON.stringify({ name: 'empty-app', version: '1.0.0' }));
    fs.writeFileSync(path.join(emptyDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n");
    const emptyBuild = await runCmd(appMosettaBin, ['build', '--standalone', '--no-typecheck'], { cwd: emptyDir, env: pnpmEnv })
      .catch((error) => error);
    expect(emptyBuild).toBeInstanceOf(Error);
    expect(String(emptyBuild.message)).toContain('preflight [NOTHING_TO_BUILD]');
    expect(fs.existsSync(path.join(emptyDir, 'dist'))).toBe(false);

    // 3b. Verify symlinked --root resolves non-hoisted .pnpm dependencies cleanly (Advisory 5)
    const symlinkRoot = path.join(workDir, 'my-app-symlink');
    const symlinkOut = path.join(workDir, 'my-app-symlink-dist');
    fs.symlinkSync(appDir, symlinkRoot);
    await runCmd(appMosettaBin, ['build', '--root', symlinkRoot, '--out', symlinkOut, '--no-typecheck'], {
      cwd: workDir,
      env: pnpmEnv,
      timeout: 120_000,
    });
    const symlinkModules = readThreeTierCatalogFromDir(path.join(symlinkOut, 'public'));
    expect(symlinkModules.some((entry) => entry?.id === 'my-app@0.0.1/hero/component' && Boolean(entry?.hasSettings))).toBe(true);
    const heroJson = JSON.parse(fs.readFileSync(path.join(symlinkOut, 'public', 'my-app@0.0.1/hero/hero.component.json'), 'utf8'));
    expect(Boolean(heroJson?.settings)).toBe(true);

    // 4. Start `mosetta dev` with verified readiness (TOCTOU retry + process/app identity check)
    const { origin, devChild, devLogs, loginUrlPath } = await startDevServerVerified({
      appMosettaBin,
      appDir,
      appName: 'my-app',
      pnpmEnv,
    });

    try {

      // 4a. Unlinked `mosetta dev` opens the offline palette sandbox directly on `/` with zero login
      const sandboxRes = await fetch(`${origin}/`);
      expect(sandboxRes.status, `mosetta dev answered on /:\n${devLogs.join('').slice(-4000)}`).toBe(200);
      const sandboxHtml = await sandboxRes.text();
      expect(sandboxHtml).toContain('Offline Sandbox');
      expect(sandboxHtml).toContain('mosetta link https://...');

      // 4b. Sandbox catalog exposes starter tiles including hero's .editor.tsx and counter's .server.ts
      const catalogRes = await fetch(`${origin}/__mosetta_sandbox__/catalog.json`);
      expect(catalogRes.status).toBe(200);
      const catalog = await catalogRes.json();
      expect(catalog.tiles.map((t) => t.name)).toEqual(expect.arrayContaining(['hero', 'counter', 'sampleCard']));
      expect(catalog.tiles.find((t) => t.name === 'hero')?.hasEditor).toBe(true);
      expect(catalog.tiles.find((t) => t.name === 'counter')?.hasServer).toBe(true);

      // 4c. Sandbox SSR stage renders hero with real SSR + hydration without login
      const stageInit = await fetch(`${origin}/__mosetta_sandbox__/stage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tileRef: 'my-app@0.0.1/hero',
          settings: { heading: 'Welcome to my-app', lead: 'Offline sandbox SSR check' },
          theme: 'light',
        }),
      });
      expect(stageInit.status).toBe(200);
      const { stageUrl } = await stageInit.json();
      const stageRes = await fetch(`${origin}${stageUrl}`);
      expect(stageRes.status).toBe(200);
      const stageHtml = await stageRes.text();
      expect(stageHtml).toContain('Welcome to my-app');
      expect(stageHtml).toContain('"ssrRendered":true');

      // 4d. Local SQLite server action works directly in sandbox mode (read + bump + sampleCard)
      const bumpRes = await fetch(`${origin}/api/server-action/my-app@0.0.1/counter/server/bump`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'sandbox', step: 2 }),
      });
      expect(bumpRes.status).toBe(200);
      expect(await bumpRes.json()).toEqual({ key: 'sandbox', count: 2 });

      // 4e. Adding a full-stack tile triggers a live rebuild and exposes its SQLite server action
      await runCmd(appMosettaBin, ['add', 'tile', 'pricingCard', '--server'], {
        cwd: appDir,
        env: pnpmEnv,
        timeout: 120_000,
      });

      await pollUntil(async () => {
        const manifestRes = await fetch(`${origin}/${releaseManifestKeyOf('my-app', '0.0.1')}`);
        if (!manifestRes.ok) return false;
        const manifest = await manifestRes.json();
        return Array.isArray(manifest?.entities)
          && manifest.entities.some((entry) => entry?.id === 'my-app@0.0.1/pricingCard/component');
      }, { timeoutMs: 60_000, label: 'live rebuild of pricingCard' });

      const actionRes = await fetch(`${origin}/api/server-action/my-app@0.0.1/pricingCard/server/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'pro', delta: 5 }),
      });
      expect(actionRes.status).toBe(200);
      expect(await actionRes.json()).toEqual({ key: 'pro', total: 5 });

      // 4f. Graceful shutdown via SIGINT removes lock & login file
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

  it('rejects a competing server returning 204 on /__mosetta_ping__ instead of mistaking it for devChild readiness', async () => {
    const tempDir = makeTempDir('mosetta-ping-spoof-');
    const loginUrlPath = path.join(tempDir, 'developer-login.url');
    const lockPath = path.join(tempDir, 'writer.lock');
    const server = http.createServer((req, res) => {
      if (req.url === '/__mosetta_ping__') {
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 502;
      res.end('competing server');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const origin = `http://127.0.0.1:${port}`;
    try {
      fs.writeFileSync(loginUrlPath, `${origin}/__mosetta__/dev/session?key=abc\n`);
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999 }));
      const ready = await isExpectedDevServerReady({
        origin,
        appName: 'my-app',
        devChild: { exitCode: null, pid: 999999 },
        devLogs: [`[cli] dev: ${origin}  (ready)\n`],
        loginUrlPath,
        lockPath,
      });
      expect(ready).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
