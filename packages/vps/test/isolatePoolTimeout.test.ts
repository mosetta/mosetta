import { describe, expect, it, vi } from 'vitest';
import type { IWorkerCode } from '@mosetta/server/types';
import { EdgeRuntimeWorkerLoader } from '../src/edgeRuntimeLoader';
import { extractSiteKey, isStaleWorkerError, isSupervisorKillError } from '../src/edgeRuntimeTypes';
import type { IEdgeRuntimeHost } from '../src/edgeRuntimeTypes';
import { IsolateMaterializer } from '../src/isolateMaterializer';
import { isolateLimitsFor, isolateTimeoutFor, shouldIsolateStream } from '../src/isolatePolicy';
import { WarmIsolatePool } from '../src/isolatePool';

function stubHost(onWrite?: (filePath: string) => Promise<void> | void) {
  const dirs: string[] = [];
  const createCalls: {
    servicePath: string;
    forceCreate?: boolean;
    envVars?: readonly (readonly [string, string])[];
    permissions?: { readonly allow_net: readonly string[]; readonly allow_env?: readonly string[] };
  }[] = [];
  const host: IEdgeRuntimeHost = {
    mkdir: vi.fn((dir) => {
      dirs.push(dir);
      return Promise.resolve();
    }),
    writeFile: vi.fn((filePath) => Promise.resolve(onWrite?.(filePath))),
    rm: vi.fn(() => Promise.resolve()),
    applySupabaseTag: vi.fn(),
    createUserWorker: vi.fn((opts) => {
      createCalls.push({
        servicePath: opts.servicePath,
        forceCreate: opts.forceCreate,
        envVars: opts.envVars,
        permissions: opts.permissions,
      });
      return Promise.resolve({ fetch: vi.fn(() => Promise.resolve(new Response('ok'))) });
    }),
  };
  return { host, dirs, createCalls };
}

describe('VPS isolate wall-clock and CPU limit policy (PM-0023)', () => {
  it('extends wall-clock and CPU limits exclusively for the trusted system code-publish isolate', () => {
    expect(isolateTimeoutFor('sa:@mosetta/api@0.0.23/code/server', 60_000)).toBe(300_000);
    expect(isolateTimeoutFor('sa:@mosetta/api@1.2.3/code/server', 60_000)).toBe(300_000);
    expect(isolateTimeoutFor('iso:|https://code.mosetta.link/:epoch1:sa:@mosetta/api@0.0.23/code/server+src:abc+rt:1', 60_000)).toBe(300_000);
    expect(isolateTimeoutFor('sa:@mosetta/api@0.0.23/code/server', 360_000)).toBe(360_000);
    expect(isolateLimitsFor('sa:@mosetta/api@0.0.31/code/server', 60_000)).toEqual({
      workerTimeoutMs: 300_000,
      cpuTimeSoftLimitMs: 15_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('sys:@mosetta/api@0.0.60:AbCdEfGhIjKlMnOpQrStUv', 60_000)).toEqual({
      workerTimeoutMs: 300_000,
      cpuTimeSoftLimitMs: 15_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('prj::sa:@mosetta/api@0.0.60:AbCdEfGhIjKlMnOpQrStUv', 60_000)).toEqual({
      workerTimeoutMs: 300_000,
      cpuTimeSoftLimitMs: 15_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('prj:tenant-id:sa:@mosetta/api@0.0.60:AbCdEfGhIjKlMnOpQrStUv', 60_000)).toEqual({
      workerTimeoutMs: 60_000,
    });
    expect(extractSiteKey('prj:tenant-123:site:engine:hash123')).toBe('tenant-123');
    expect(extractSiteKey('sys:@mosetta/editor@0.0.166:hash123')).toBe('sys:@mosetta/editor@0.0.166:hash123');
  });

  it('keeps the strict default limits for all tenant sites and non-publish actions', () => {
    expect(isolateLimitsFor('site:landing:ssr', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('iso:tenant-id|https://code.mosetta.link/:epoch1:sa:@mosetta/api@0.0.23/code/server+src:abc+rt:1', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('sa:@acme/shop@1.0.0/code/server', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('sa:@mosetta/api@0.0.23/other/server', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('sa:@mosetta/platform@0.0.48/projects/server', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('sa:@acme/assistant@0.0.38/assistant/server', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('sa:@mosetta/assistant@0.0.38/other/server', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('once:1234', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
  });

  it('extends wall-clock and CPU limits for the trusted assistant isolate and isolates SSE turns into ephemeral workers', async () => {
    const assistantIso = 'prj:assistant-proj:sa:@mosetta/assistant@0.0.38:AbCdEfGhIjKlMnOpQrStUv';
    expect(isolateLimitsFor(assistantIso, 60_000)).toEqual({
      workerTimeoutMs: 600_000,
      cpuTimeSoftLimitMs: 15_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('sys:@mosetta/assistant@0.0.38:AbCdEfGhIjKlMnOpQrStUv', 60_000)).toEqual({
      workerTimeoutMs: 600_000,
      cpuTimeSoftLimitMs: 15_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('iso:assistant-proj|https://code.mosetta.link/:epoch1:sa:@mosetta/assistant@0.0.38/assistant/server+src:abc+rt:1', 60_000)).toEqual({
      workerTimeoutMs: 600_000,
      cpuTimeSoftLimitMs: 15_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('sa:@mosetta/assistant@0.0.38/assistant/server', 60_000)).toEqual({
      workerTimeoutMs: 600_000,
      cpuTimeSoftLimitMs: 15_000,
      cpuTimeHardLimitMs: 30_000,
    });

    const sseReq = new Request('https://docs.mosetta.link/api/server-action/@mosetta/assistant@0.0.38/assistant/server/turn', {
      method: 'POST',
      headers: { accept: 'text/event-stream' },
    });
    const jsonReq = new Request('https://docs.mosetta.link/api/server-action/@mosetta/assistant@0.0.38/assistant/server/tools', {
      method: 'POST',
      headers: { accept: 'application/json' },
    });
    expect(shouldIsolateStream(assistantIso, sseReq)).toBe(true);
    expect(shouldIsolateStream(assistantIso, jsonReq)).toBe(false);
    expect(shouldIsolateStream('site:tenant:ssr', sseReq)).toBe(false);
    expect(shouldIsolateStream('sa:@acme/assistant@0.0.38/assistant/server', sseReq)).toBe(false);

    const { host, createCalls } = stubHost();
    const loader = new EdgeRuntimeWorkerLoader(host, { isolatesDir: '/tmp/iso-assistant', capPort: 9001 });
    const code: IWorkerCode = { mainModule: 'index.js', modules: { 'index.js': 'export default {}' } };
    const stub = loader.get(assistantIso, () => code);
    const ep = stub.getEntrypoint('default', { props: { bindings: {} } });

    const first = await ep.fetch(sseReq.clone());
    await first.text();
    const second = await ep.fetch(sseReq.clone());
    await second.text();
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0].forceCreate).toBe(true);
    expect(createCalls[1].forceCreate).toBe(true);
    expect(createCalls[0].servicePath).not.toBe(createCalls[1].servicePath);
    loader.dispose();
  });

  it('classifies retired and pre-send supervisor cancellations as stale worker errors, preserving mid-request kill detection', () => {
    const retired = new Error('user worker failed to respond: request cannot be handled because the worker has already retired');
    expect(isStaleWorkerError(retired)).toBe(true);
    expect(isSupervisorKillError(retired)).toBe(false);

    const preSend = new Error('failed to send request to user worker: request has been cancelled by supervisor');
    expect(isStaleWorkerError(preSend)).toBe(true);
    expect(isSupervisorKillError(preSend)).toBe(false);

    const midRequest = new Error('user worker failed to respond: request has been cancelled by supervisor');
    expect(isSupervisorKillError(midRequest)).toBe(true);
    expect(isStaleWorkerError(midRequest)).toBe(false);
  });

  it('coalesces concurrent cold getOrCreate calls, refreshes warm isolates before wall-clock expiry, and isolates ephemeral dirs', async () => {
    let clock = 100_000;
    const { host, createCalls } = stubHost(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    const materializer = new IsolateMaterializer({
      host,
      capPort: 9001,
      publicReadOrigins: [],
      publicReadToken: 'tok',
    });
    const pool = new WarmIsolatePool({
      host,
      capPort: 9001,
      materializer,
      isolatesDir: '/tmp/iso',
      maxWarmIsolates: 8,
      memoryLimitMb: 128,
      workerTimeoutMs: 60_000,
      now: () => clock,
    });
    const code: IWorkerCode = { mainModule: 'index.js', modules: { 'index.js': 'export default {}', 'module.js': 'export const x = 1;' } };
    const factory = vi.fn(() => code);

    // Two concurrent cold requests must materialize and spawn only once.
    const [first, second] = await Promise.all([
      pool.getOrCreate('site:concurrent', factory, false),
      pool.getOrCreate('site:concurrent', factory, false),
    ]);
    expect(first).toBe(second);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(createCalls).toHaveLength(1);

    // Within lifetime, returns warm isolate without respawning.
    clock += 24_999;
    expect(await pool.getOrCreate('site:concurrent', factory, false)).toBe(first);
    expect(createCalls).toHaveLength(1);

    // The supervisor retires this worker at 30s. Refresh once for concurrent arrivals at 25s.
    clock += 1;
    expect(pool.has('site:concurrent')).toBe(false);
    const [refreshed, concurrent] = await Promise.all([
      pool.getOrCreate('site:concurrent', factory, false),
      pool.getOrCreate('site:concurrent', factory, false),
    ]);
    expect(concurrent).toBe(refreshed);
    expect(refreshed).not.toBe(first);
    expect(createCalls).toHaveLength(2);
    expect(createCalls[1]?.forceCreate).toBe(true);
    // Both cold spawn and warm respawn isolate host env with `envVars: []` + `allow_env: []`.
    expect(createCalls[0]?.envVars).toEqual([]);
    expect(createCalls[0]?.permissions).toEqual({ allow_net: ['public-egress:9001'], allow_env: [] });
    expect(createCalls[1]?.envVars).toEqual([]);
    expect(createCalls[1]?.permissions).toEqual({ allow_net: ['public-egress:9001'], allow_env: [] });

    // Concurrent ephemeral spawns use unique directories so teardown never clobbers a sibling.
    const [eph1, eph2] = await Promise.all([
      pool.getOrCreate('same-name', factory, true),
      pool.getOrCreate('same-name', factory, true),
    ]);
    expect(eph1.dir).not.toBe(eph2.dir);
  });
});
