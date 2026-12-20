import { describe, expect, it } from 'vitest';
import { isolateLimitsFor, shouldIsolateStream } from '../src/isolatePolicy';

describe('VPS isolate wall-clock and CPU limit policy', () => {
  it('extends wall-clock and CPU limits exclusively for the trusted system code-publish isolate', () => {
    expect(isolateLimitsFor('sa:@mosetta/api@0.0.23/code/server', 60_000).workerTimeoutMs).toBe(300_000);
    expect(isolateLimitsFor('sa:@mosetta/api@1.2.3/code/server', 60_000).workerTimeoutMs).toBe(300_000);
    expect(isolateLimitsFor('iso:|https://code.mosetta.link/:epoch1:sa:@mosetta/api@0.0.23/code/server+src:abc+rt:1', 60_000).workerTimeoutMs).toBe(300_000);
    expect(isolateLimitsFor('sa:@mosetta/api@0.0.23/code/server', 360_000).workerTimeoutMs).toBe(360_000);
    expect(isolateLimitsFor('sa:@mosetta/api@0.0.31/code/server', 60_000)).toEqual({
      workerTimeoutMs: 300_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('sys:@mosetta/api@0.0.60:AbCdEfGhIjKlMnOpQrStUv', 60_000)).toEqual({
      workerTimeoutMs: 300_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('prj::sa:@mosetta/api@0.0.60:AbCdEfGhIjKlMnOpQrStUv', 60_000)).toEqual({
      workerTimeoutMs: 300_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('prj:tenant-id:sa:@mosetta/api@0.0.60:AbCdEfGhIjKlMnOpQrStUv', 60_000)).toEqual({
      workerTimeoutMs: 60_000,
    });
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

  it('extends wall-clock and CPU limits for the trusted assistant isolate and isolates SSE turns into ephemeral workers', () => {
    const assistantIso = 'prj:assistant-proj:sa:@mosetta/assistant@0.0.38:AbCdEfGhIjKlMnOpQrStUv';
    expect(isolateLimitsFor(assistantIso, 60_000)).toEqual({
      workerTimeoutMs: 600_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('sys:@mosetta/assistant@0.0.38:AbCdEfGhIjKlMnOpQrStUv', 60_000)).toEqual({
      workerTimeoutMs: 600_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('iso:assistant-proj|https://code.mosetta.link/:epoch1:sa:@mosetta/assistant@0.0.38/assistant/server+src:abc+rt:1', 60_000)).toEqual({
      workerTimeoutMs: 600_000,
      cpuTimeHardLimitMs: 30_000,
    });
    expect(isolateLimitsFor('sa:@mosetta/assistant@0.0.38/assistant/server', 60_000)).toEqual({
      workerTimeoutMs: 600_000,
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
  });
});
