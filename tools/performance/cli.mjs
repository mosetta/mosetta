import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolve } from 'node:path';
import { loadE2eSecret } from '../db-stress/lib/safety.mjs';
import { CleanupTracker } from '../db-stress/lib/stageClient.mjs';
import { createProject } from './fixtures/project.mjs';
import { writeReport } from './report.mjs';
import { discover } from './runner/catalog.mjs';
import { experiment, profiles } from './runner/experiment.mjs';
import { monitor, preflight } from './runner/monitor.mjs';
import { skippedVps } from './runner/window.mjs';

async function checkWindow(wait = false) {
  // The job holds the same GitHub concurrency group as the VPS activation job.
  // A deployment waiting for this lock cannot switch the measured version.
  const locked = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_WORKFLOW === 'Performance';
  const excluded = locked ? ['e2e-canary'] : ['Deploy stages', 'e2e-canary', 'Performance'];
  for (let attempt = 0; ; attempt++) {
    const conflicts = busyRuns(excluded);
    if (!conflicts.length) return;
    if (!locked && attempt < 3 && conflicts.every(run => run.workflowName === 'e2e-canary')) {
      // The matrix jobs for a CF-only dispatch need a moment to record the skipped VPS steps.
      await sleep(5000);
      continue;
    }
    if (!wait || !locked || attempt >= 48) throw new Error('Busy stage: ' + conflicts.map(r => r.databaseId).join(', '));
    console.log('Waiting for stage canaries');
    await sleep(20_000);
  }
}

function busyRuns(excluded) {
  const json = execFileSync('gh', ['run', 'list', '--repo', 'mosetta/mosetta', '--limit', '40',
    '--json', 'databaseId,workflowName,status'], { encoding: 'utf8', timeout: 20_000 });
  return JSON.parse(json).filter(run => run.status !== 'completed'
    && String(run.databaseId) !== process.env.GITHUB_RUN_ID
    && excluded.includes(run.workflowName))
    .filter(run => {
      if (run.workflowName !== 'e2e-canary') return true;
      const details = execFileSync('gh', ['run', 'view', String(run.databaseId), '--repo', 'mosetta/mosetta',
        '--json', 'jobs,event'], { encoding: 'utf8', timeout: 20_000 });
      return !skippedVps(JSON.parse(details));
    });
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  target: { type: 'string' }, profile: { type: 'string', default: 'smoke' }, out: { type: 'string' },
  browser: { type: 'boolean', default: false },
} });
const [command, selection] = positionals;
const cases = await discover();
if (command === 'list') {
  for (const item of cases.values()) console.log(item.id, item.title);
} else if (command === 'run' && values.profile === 'matrix' && values.target === 'stage-vps'
  && positionals.length <= 2 && !values.browser) {
  await checkWindow(true);
  const { matrixSession } = await import('./runner/matrix-session.mjs');
  await matrixSession({ cases, out: values.out, checkWindow, selection });
} else if (command === 'run' && values.target === 'stage-vps' && profiles.includes(values.profile)
  && !(['capacity-100', 'capacity-minute'].includes(values.profile) && selection)
  && positionals.length <= 2 && (!selection || cases.has(selection))) {
  await checkWindow(true);
  await live();
} else {
  throw new Error('Use list or run [case-id] --target stage-vps --profile smoke|steady|capacity|isolation|capacity-v1|capacity-100|capacity-minute|matrix [--out dir] [--browser]');
}

async function live() {
  const { deployPalette } = await import('./fixtures/palette.mjs');
  const secret = loadE2eSecret({});
  const cleanup = new CleanupTracker();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  const out = resolve(values.out ?? 'reports/performance-' + Date.now());
  const report = {
    startedAt: new Date().toISOString(), profile: values.profile + '.' + (selection || (values.profile === 'capacity-v1' ? 'mix-v1' : 'mix-v2')),
    ...preflight(), topology: 'vps10gb', fixture: 'catalog-v1', stages: [], stopReason: 'setup', cleanup: false,
  };
  console.log('Primary', report.version, 'report', out);
  const projects = [];
  let phase = 'project setup';
  try {
    for (const marker of ['A', 'B']) {
      controller.signal.throwIfAborted();
      console.log('Creating fixture', marker);
      phase = 'project setup ' + marker;
      const project = await createProject({ secret, marker, cleanup });
      phase = 'palette setup ' + marker;
      const palette = await deployPalette({ ...project, marker });
      projects.push({ ...project, ...palette, marker });
    }
    phase = 'route check';
    controller.signal.throwIfAborted();
    await checkWindow();
    const watch = await monitor(projects.map(p => p.origin), cleanup);
    if (watch.runtime !== report.runtime || watch.version !== report.version || projects[0].editorVersion !== projects[1].editorVersion) {
      throw new Error('Stage revision changed');
    }
    report.fixture += ' editor-' + projects[0].editorVersion;
    if (values.browser) {
      phase = 'browser check';
      const { browserCheck } = await import('./fixtures/browser.mjs');
      for (const project of projects) console.log(await browserCheck(project));
    }
    phase = 'measurement';
    report.stopReason = await experiment({ projects, cases, profile: values.profile, selection,
      watch, signal: controller.signal, report, out });
  } catch (error) {
    // Third-party failures can include credentials or payloads. Print only phase and code location.
    const frames = [...String(error.stack).matchAll(/\/performance\/([a-zA-Z/]+\.mjs:\d+:\d+)/g)];
    console.error('Failed during', phase, frames.slice(0, 3).map(match => match[1]));
    report.stopReason = 'failed ' + phase + ' ' + report.stopReason;
    process.exitCode = 1;
  } finally {
    const results = await cleanup.runAll();
    for (const task of results) console.log('Cleanup', task.label.split('-stress-')[0], task.ok);
    report.cleanup = results.every(task => task.ok);
    if (!report.cleanup) process.exitCode = 1;
    try {
      const after = preflight();
      report.revisionVerified = after.version === report.version && after.runtime === report.runtime;
    } finally {
      writeReport(out, report);
    }
    if (!report.revisionVerified) throw new Error('Stage revision changed during the run');
  }
}
