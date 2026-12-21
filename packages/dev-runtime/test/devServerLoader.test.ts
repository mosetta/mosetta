import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createDevRuntime, createMemoryBuildStore, createMemoryDevRuntime, startDevServer } from '../src/dev-runtime';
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

describe('portless dev loader ownership', () => {
  it('awaits readiness and disposes a failed loader without changing engines', async () => {
    const loader = createLoader();
    loader.ready.mockRejectedValueOnce(new Error('Missing binary'));
    await expect(createMemoryDevRuntime({ engine: 'workerd', createLoader: () => loader }))
      .rejects.toThrow('Missing binary');
    expect(loader.dispose).toHaveBeenCalledOnce();
  });

  it('passes limits through, reports diagnostics and disposes a custom loader exactly once', async () => {
    const loader = createLoader();
    const factory = vi.fn((_options: IDevLoaderSettings) => loader);
    const onLimitViolation = vi.fn();
    const app = await createMemoryDevRuntime({
      createLoader: factory, maxWarmIsolates: 2, limits: { maxCpuMs: 34 }, onLimitViolation,
    });
    try {
      expect(loader.ready).toHaveBeenCalledOnce();
      const [settings] = factory.mock.calls[0];
      expect(settings).toMatchObject({ cpuMs: 34, maxWarm: 2 });
      settings.onLimit('cpu', 'renderer');
      expect(onLimitViolation).toHaveBeenCalledWith(expect.objectContaining({ code: 'CPU_LIMIT_EXCEEDED' }), 'renderer');
    } finally {
      await Promise.all([app.close(), app.close()]);
    }
    expect(loader.dispose).toHaveBeenCalledOnce();
  });

  it('borrows an injected loader without invoking the factory', async () => {
    const loader = createLoader();
    const factory = vi.fn(createLoader);
    const app = await createDevRuntime({
      appRoot: '.', databaseDir: ':memory:', buildStore: createMemoryBuildStore(), loader, createLoader: factory,
    });
    await app.close();
    expect(factory).not.toHaveBeenCalled();
    expect(loader.dispose).not.toHaveBeenCalled();
  });

  it('rejects a provider transport that would intercept the app origin before starting the loader', async () => {
    const factory = vi.fn(createLoader);
    await expect(createMemoryDevRuntime({ providerFetch: fetch, createLoader: factory }))
      .rejects.toMatchObject({ code: 'INVALID_PROVIDER_ORIGIN' });
    expect(factory).not.toHaveBeenCalled();
  });
});
