import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryBuildStore, startDevServer } from '../src/dev-runtime';
import { resolveServerLimits } from '../src/devServerLoader';
import type { IDevLoaderSettings, IManagedDevLoader } from '../src/dev-runtime';

function createLoader() {
  return {
    ready: vi.fn(() => Promise.resolve()),
    get: vi.fn<IManagedDevLoader['get']>(),
    dispose: vi.fn(() => Promise.resolve()),
  };
}

describe('dev HTTP loader ownership', () => {
  it('uses the same HTTP budget on cold renders and honors explicit overrides', () => {
    try {
      vi.stubEnv('MOSETTA_DEV_MAX_CPU_MS', undefined);
      expect(resolveServerLimits({}).maxCpuMs).toBe(750);
      vi.stubEnv('MOSETTA_DEV_MAX_CPU_MS', '100');
      expect(resolveServerLimits({}).maxCpuMs).toBe(100);
      expect(resolveServerLimits({ maxCpuMs: 42 }).maxCpuMs).toBe(42);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects startup when the native runtime is unavailable and releases the loader', async () => {
    const loader = createLoader();
    loader.ready.mockRejectedValueOnce(new Error('Missing binary'));
    await expect(startDevServer({ appRoot: '.', port: 0, createLoader: () => loader }))
      .rejects.toThrow('Missing binary');
    expect(loader.dispose).toHaveBeenCalledOnce();
  });

  it('reports the configured resource budgets to the dev overlay and closes once', async () => {
    const appRoot = await mkdtemp(join(tmpdir(), 'mosetta-dev-host-'));
    const buildStore = createMemoryBuildStore();
    const loader = createLoader();
    const factory = vi.fn((_options: IDevLoaderSettings) => loader);
    const onLimitViolation = vi.fn();
    let server;
    try {
      server = await startDevServer({
        port: 0, appRoot, buildStore, onLimitViolation, createLoader: factory,
        limits: { maxCpuMs: 42, maxWallMs: 1500, maxMemoryMb: 96, maxSubrequests: 8 },
      });
      expect(loader.ready).toHaveBeenCalledOnce();
      const [settings] = factory.mock.calls[0];
      expect(settings).toMatchObject({ cpuMs: 42, timeoutMs: 1500, memoryMb: 96, maxSubrequests: 8 });
      for (const [kind, code] of [
        ['cpu', 'CPU_LIMIT_EXCEEDED'],
        ['memory', 'MEMORY_LIMIT_EXCEEDED'],
        ['subrequests', 'SUBREQUEST_LIMIT_EXCEEDED'],
        ['timeout', 'WALL_TIMEOUT'],
      ] as const) {
        settings.onLimit(kind, 'worker-key');
        expect(onLimitViolation).toHaveBeenLastCalledWith(expect.objectContaining({ code }), 'worker-key');
        const status = await fetch(server.origin + '/__mosetta_dev__/status.json');
        const diagnostic = (await status.json()).runtime;
        expect(diagnostic).toContain(`[${code}] (worker-key)`);
        if (kind === 'cpu') expect(diagnostic).toContain('42 ms CPU budget');
      }
      await Promise.all([server.close(), server.close()]);
      expect(loader.dispose).toHaveBeenCalledOnce();
    } finally {
      await server?.close();
      await rm(appRoot, { recursive: true, force: true });
    }
  });
});
