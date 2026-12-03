import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { containerArgs } from '../../../apps/builder/broker.mjs';
import { packBuildArchive } from '../../cli/src/buildArchivePacker.mjs';
import { parseTar } from '../../tar/src/tar.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const worker = fileURLToPath(new URL('../../../apps/builder/server.mjs', import.meta.url));
const root = fileURLToPath(new URL('./fixtures/renderapp', import.meta.url));

function runWorker(body) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [worker, '--stdio', '/build'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return reject(error);
        const entries = parseTar(stdout.subarray(1));
        const report = entries.find((entry) => entry.name === 'report.json');
        resolve({ ok: stdout[0], report: JSON.parse(new TextDecoder().decode(report.data)), entries });
      });
    child.stdin.end(body);
  });
}

describe('disposable build jobs', () => {
  it('creates an unprivileged, bounded networkless job with only its permitted registry socket volume', () => {
    const config = { id: 'test-job', label: 'test', image: 'builder', volume: 'test-registry' };
    const archive = containerArgs({ ...config, path: '/build' });
    expect(archive).toEqual(expect.arrayContaining(['--read-only', '--user', '1000:1000', '--cap-drop', 'ALL', '--memory', '--pids-limit', '--cpus']));
    expect(archive[archive.indexOf('--network') + 1]).toBe('none');
    expect(archive).not.toContain('--mount');
    const sources = containerArgs({ ...config, path: '/build-sources' });
    expect(sources[sources.indexOf('--mount') + 1]).toBe('type=volume,src=test-registry,dst=/run/mosetta-registry,readonly');
  });

  it('returns a failed report and then builds an ordinary archive in a fresh worker', async () => {
    expect((await runWorker(Buffer.alloc(1024))).report.ok).toBe(false);
    const archive = await packBuildArchive({ root, frameworkDir: nodeBinding.frameworkDir, mode: 'development' });
    const rebuilt = await runWorker(archive);
    expect(rebuilt.ok).toBe(1);
    expect(rebuilt.report.ok).toBe(true);
    expect(rebuilt.entries.some((entry) => entry.name.startsWith('out/'))).toBe(true);
  }, 60_000);
});
