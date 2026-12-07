import { describe, expect, it } from 'vitest';
import { isolateTimeoutFor } from '../src/isolatePool';

describe('VPS isolate wall-clock timeout policy (PM-0023)', () => {
  it('extends wall-clock timeout exclusively for the trusted system code-publish isolate', () => {
    expect(isolateTimeoutFor('sa:@mosetta/api@0.0.23/code/server', 60_000)).toBe(180_000);
    expect(isolateTimeoutFor('sa:@mosetta/api@1.2.3/code/server', 60_000)).toBe(180_000);
    expect(isolateTimeoutFor('iso:|https://code.mosetta.link/:epoch1:sa:@mosetta/api@0.0.23/code/server+src:abc+rt:1', 60_000)).toBe(180_000);
    expect(isolateTimeoutFor('sa:@mosetta/api@0.0.23/code/server', 240_000)).toBe(240_000);
  });

  it('keeps the strict default timeout for all tenant sites and non-publish actions', () => {
    expect(isolateTimeoutFor('site:landing:ssr', 60_000)).toBe(60_000);
    expect(isolateTimeoutFor('iso:tenant-id|https://code.mosetta.link/:epoch1:sa:@mosetta/api@0.0.23/code/server+src:abc+rt:1', 60_000)).toBe(60_000);
    expect(isolateTimeoutFor('sa:@acme/shop@1.0.0/code/server', 60_000)).toBe(60_000);
    expect(isolateTimeoutFor('sa:@mosetta/api@0.0.23/other/server', 60_000)).toBe(60_000);
    expect(isolateTimeoutFor('sa:@mosetta/cabinet@0.0.48/projects/server', 60_000)).toBe(60_000);
    expect(isolateTimeoutFor('once:1234', 60_000)).toBe(60_000);
  });
});
