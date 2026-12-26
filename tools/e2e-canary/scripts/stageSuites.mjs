import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { poolEnabled, StagePoolError, stagePool } from '../lib/stagePool.mjs';

function runCommand([command, ...args], extraEnv) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    if (extraEnv) {
      // Playwright's own environment overrides take precedence over per-suite output folders.
      for (const key of Object.keys(env)) {
        if (/^PLAYWRIGHT_(HTML_REPORT|HTML_OUTPUT_DIR|JSON_OUTPUT_.*|LAST_RUN_OUTPUT_FILE)$/.test(key)) delete env[key];
      }
      if (env.MOSETTA_E2E_REPORT !== 'adapter-parity') delete env.MOSETTA_OPERATOR_TOKEN;
    }
    const child = spawn(command, args, { stdio: 'inherit', env });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function runSuite(command, suite, run, pool) {
  if (!pool) return run(command);
  if (suite === 'public-front') {
    return run(command, {
      MOSETTA_E2E_REPORT: suite, MOSETTA_E2E_POOL: '0',
      MOSETTA_E2E_LEASE: '', E2E_SIGN_IN_SECRET: '', MOSETTA_OPERATOR_TOKEN: '',
    });
  }
  if (suite === 'stage-fleet') {
    // Stage fleet checks are read-only against permanent showcase sites and use a fixed account.
    return run(command, {
      MOSETTA_E2E_REPORT: suite, MOSETTA_E2E_POOL: '0',
      MOSETTA_E2E_LEASE: '', MOSETTA_OPERATOR_TOKEN: '',
    });
  }
  const lease = await pool.acquire();
  try {
    return await run(command, {
      MOSETTA_E2E_POOL: '1', MOSETTA_E2E_LEASE: lease, MOSETTA_E2E_REPORT: suite,
    });
  } finally {
    await pool.release(lease);
  }
}

export async function runStageSuites(target, selection, run, pool) {
  if (!['stage-cf', 'stage-vps'].includes(target)) throw new Error('Expected stage-cf or stage-vps');
  const commands = {
    'public-front': ['pnpm', 'run', 'test:public'],
    'stage-fleet': ['pnpm', 'run', 'test:fleet'],
    'api-smoke': ['node', 'scripts/apiSmoke.mjs'],
    'adapter-parity': ['node', 'scripts/adapterParity.mjs', '--adapter', target, '--out', `reports/parity-${target}.json`],
    'workbench-ui': ['pnpm', 'run', 'test:ui'],
    'platform-full': ['pnpm', 'run', 'test:full'],
    'site-archive': ['pnpm', 'run', 'test:archive'],
  };
  if (selection !== 'all' && !Object.hasOwn(commands, selection)) throw new Error('Unsupported stage suite');

  const start = performance.now();
  async function check(suite) {
    if (selection !== 'all' && selection !== suite) return { suite, status: 'skipped' };
    const started = performance.now();
    console.log(`=== Running ${suite} on ${target} ===`);
    let exitCode;
    try {
      exitCode = await runSuite(commands[suite], suite, run, pool);
    } catch (error) {
      console.error(`Could not run ${suite}: ${error instanceof StagePoolError ? error.message : 'process error'}`);
      exitCode = 1;
    }
    const durationMs = Math.round(performance.now() - started);
    console.log(`=== Finished ${suite} in ${durationMs}ms (exit ${exitCode}) ===`);
    return exitCode === 0
      ? { suite, status: 'passed', durationMs }
      : { suite, status: 'failed', durationMs, exitCode };
  }

  // Keep the latency probe isolated. The three browser suites can run concurrently
  // only with independent owner quotas, sessions, project cleanup and reports.
  const api = await check('api-smoke');
  const [front, parity] = await Promise.all([check('public-front'), check('adapter-parity')]);
  const browsers = ['stage-fleet', 'workbench-ui', 'platform-full', 'site-archive'];
  const suites = [front, api, parity];
  if (pool) suites.push(...await Promise.all(browsers.map(check)));
  else for (const suite of browsers) suites.push(await check(suite));
  return {
    target,
    sha: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
    timestamp: new Date().toISOString(),
    durationMs: Math.round(performance.now() - start),
    ok: suites.every(({ status }) => status !== 'failed'),
    suites,
  };
}

// The dashboard publishes the report tree from its root index.
function writeReportIndex(suites) {
  const links = suites
    .filter(({ suite, status }) => status !== 'skipped' && fs.existsSync(`playwright-report/${suite}/index.html`))
    .map(({ suite, status }) => `<li><a href="${suite}/index.html">${suite}</a> (${status})</li>`);
  if (links.length) {
    fs.writeFileSync('playwright-report/index.html',
      `<!doctype html><meta charset="utf-8"><title>Stage reports</title><ul>${links.join('')}</ul>`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  fs.mkdirSync('reports', { recursive: true });
  const { E2E_TARGET, E2E_SUITE, MOSETTA_E2E_POOL, E2E_SIGN_IN_SECRET } = process.env;
  const pool = poolEnabled(MOSETTA_E2E_POOL) ? stagePool(E2E_TARGET, E2E_SIGN_IN_SECRET) : null;
  const summary = await runStageSuites(E2E_TARGET, E2E_SUITE, runCommand, pool);
  if (pool) writeReportIndex(summary.suites);
  fs.writeFileSync('reports/stage-summary.json', JSON.stringify(summary, null, 2) + '\n');
  if (!summary.ok) process.exitCode = 1;
}
