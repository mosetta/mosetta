import { describe, expect, it } from 'vitest';
import { isolateLimitsFor, isolateTimeoutFor } from '../src/isolatePool';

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
  });

  it('keeps the strict default limits for all tenant sites and non-publish actions', () => {
    expect(isolateLimitsFor('site:landing:ssr', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('iso:tenant-id|https://code.mosetta.link/:epoch1:sa:@mosetta/api@0.0.23/code/server+src:abc+rt:1', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('sa:@acme/shop@1.0.0/code/server', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('sa:@mosetta/api@0.0.23/other/server', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('sa:@mosetta/cabinet@0.0.48/projects/server', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
    expect(isolateLimitsFor('once:1234', 60_000)).toEqual({ workerTimeoutMs: 60_000 });
  });
});
