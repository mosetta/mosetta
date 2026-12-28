import { resolve } from 'node:path';
import { CleanupTracker } from '../../db-stress/lib/stageClient.mjs';
import { loadE2eSecret } from '../../db-stress/lib/safety.mjs';
import { createProject } from '../fixtures/project.mjs';
import { deployPalette } from '../fixtures/palette.mjs';
import { writeMatrix } from '../matrix-report.mjs';
import { monitor, preflight } from './monitor.mjs';
import { matrixRun, refineMatrix, selectedRows } from './matrix.mjs';

export async function inPairs(values, callback) {
  for (let i = 0; i < values.length; i += 2) {
    // Let both calls register their cleanups before unwinding a failed batch.
    const results = await Promise.allSettled(values.slice(i, i + 2).map(callback));
    const failed = results.find(item => item.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

export async function matrixSession({ cases, out, checkWindow, selection }) {
  const primary = preflight();
  selectedRows(selection, primary.runtime);
  const directory = resolve(out ?? 'reports/matrix-' + Date.now());
  const secret = loadE2eSecret({});
  const markers = [...'ABCDEFGHIJ'];
  const trackers = markers.map(() => new CleanupTracker());
  const routing = new CleanupTracker();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  let sequence = 0;
  let phase = 'project and palette preparation';
  const report = { startedAt: new Date().toISOString(), ...primary, cells: [], cleanup: false };
  const save = () => writeMatrix(directory, report);
  const projects = [];
  try {
    await inPairs(markers, async marker => {
      controller.signal.throwIfAborted();
      const index = markers.indexOf(marker);
      const project = await createProject({ secret, marker, cleanup: trackers[index] });
      // A program access token normally expires after ten minutes. Build while
      // this pair is fresh instead of queuing ten releases behind one token wave.
      controller.signal.throwIfAborted();
      const palette = await deployPalette({ ...project, marker, matrix: true });
      projects[index] = { ...project, ...palette, marker };
      console.log('Prepared', marker);
    });
    report.editor = projects[0].editorVersion;
    if (projects.some(p => p.editorVersion !== report.editor)) throw new Error('Editor revision changed');
    phase = 'primary route';
    await checkWindow();
    const watch = await monitor(projects.map(p => p.origin), routing);
    if (watch.runtime !== report.runtime || watch.version !== report.version) throw new Error('Stage revision changed');
    phase = 'measurements';
    report.startedAt = new Date().toISOString();
    const options = { projects, cases, selection, signal: controller.signal, watch, report, save, nextId: () => ++sequence,
      beforeGroup: async () => checkWindow() };
    await matrixRun(options);
    await refineMatrix(options);
    if (report.cells.some(c => !c.steps.length && !c.stop.startsWith('cache hits '))) {
      throw new Error('Some operations could not be verified');
    }
  } catch (error) {
    const frames = [...String(error.stack).matchAll(/\/performance\/([a-zA-Z/.-]+\.mjs:\d+:\d+)/g)];
    console.error('Matrix failed during', phase, frames.slice(0, 3).map(match => match[1]));
    process.exitCode = 1;
  } finally {
    const checks = await routing.runAll();
    await inPairs(trackers, async tracker => { checks.push(...await tracker.runAll()); });
    for (const check of checks) {
      if (!check.ok) console.error('Unconfirmed cleanup', check.label);
    }
    report.cleanup = checks.every(check => check.ok);
    save();
    console.log('Cleanup', checks.length, report.cleanup);
    const after = preflight();
    if (!report.cleanup || after.version !== report.version || after.runtime !== report.runtime) process.exitCode = 1;
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
