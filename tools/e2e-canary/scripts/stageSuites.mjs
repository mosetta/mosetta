import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

function runCommand([command, ...args]) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export async function runStageSuites(target, selection, run) {
  if (!['stage-cf', 'stage-vps'].includes(target)) throw new Error('Expected stage-cf or stage-vps');
  const commands = {
    'public-front': ['pnpm', 'run', 'test:public'],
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
      exitCode = await run(commands[suite]);
    } catch (error) {
      console.error(`Could not start ${suite}: ${error.code ?? 'unknown error'}`);
      exitCode = 1;
    }
    const durationMs = Math.round(performance.now() - started);
    console.log(`=== Finished ${suite} in ${durationMs}ms (exit ${exitCode}) ===`);
    return exitCode === 0
      ? { suite, status: 'passed', durationMs }
      : { suite, status: 'failed', durationMs, exitCode };
  }

  // Keep the API latency probe isolated. Only the anonymous browser can share a stage with
  // parity. All signed-in suites share a one-site quota and all browsers share a report directory.
  const api = await check('api-smoke');
  const [front, parity] = await Promise.all([check('public-front'), check('adapter-parity')]);
  const suites = [front, api, parity, await check('workbench-ui'), await check('platform-full'), await check('site-archive')];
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  fs.mkdirSync('reports', { recursive: true });
  const summary = await runStageSuites(process.env.E2E_TARGET, process.env.E2E_SUITE, runCommand);
  fs.writeFileSync('reports/stage-summary.json', JSON.stringify(summary, null, 2) + '\n');
  if (!summary.ok) process.exitCode = 1;
}
