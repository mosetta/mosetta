import { channel } from 'node:diagnostics_channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import { VpsFailureProfile } from '../src/vpsFailureProfile';
import { VpsRegistryLookups } from '../src/vpsRegistryLookups';
import { VpsSqlSessions } from '../src/vpsSqlSessions';

const failures = channel('mosetta.vps.failure');
const events: unknown[] = [];
const record = (value: unknown) => {
  events.push(value);
};

afterEach(() => {
  failures.unsubscribe(record);
  events.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('local VPS failure profile', () => {
  it('counts only 503s by fixed landmarks, preserving the response and the original rejection', async () => {
    expect(VpsFailureProfile.forRequest('POST')).toBeUndefined();
    failures.subscribe(record);
    const probe = VpsFailureProfile.forRequest('POST')!;
    const request = new Request('https://private.invalid/route?secret=private', { headers: { authorization: 'Bearer private' } });
    const denied = new Error('private');
    const spy = vi.spyOn(IdentityHostAccess.prototype, 'caller').mockRejectedValueOnce(denied).mockResolvedValueOnce(null);
    const caller = probe.identity(request, 'private', {}, {});
    await expect(caller.caller()).rejects.toBe(denied);
    const response = new Response('private', { status: 503, headers: { 'x-private': 'private' } });
    probe.finish(response);
    expect(response.bodyUsed).toBe(false);
    expect([...response.headers]).toEqual([['content-type', 'text/plain;charset=UTF-8'], ['x-private', 'private']]);
    const next = VpsFailureProfile.forRequest('GET')!;
    const retry = next.identity(request, 'private', {}, {});
    expect(await retry.caller()).toBeNull();
    next.finish(response);
    expect(spy).toHaveBeenCalledTimes(2);
    VpsFailureProfile.forRequest('private')!.finish(response);
    for (const status of [200, 401, 403, 500]) VpsFailureProfile.forRequest('GET')!.finish(new Response(null, { status }));
    expect(events).toEqual(['post.callerFailed', 'get.afterCaller', 'other.beforeIdentity']);
  });

  it('keeps a queue deadline distinct from aborts and caller data', async () => {
    vi.useFakeTimers();
    failures.subscribe(record);
    const release = Promise.withResolvers<void>();
    const pool = new VpsSqlSessions();
    const hold = () => release.promise;
    const held = Array.from({ length: 4 }, () => pool.run(undefined, hold));
    const cancel = new AbortController();
    const ignored = pool.run(undefined, () => release.promise, cancel.signal);
    cancel.abort();
    await expect(ignored).rejects.toThrow(/wait ended/);
    const stale = pool.run(undefined, () => release.promise);
    const reads = new VpsRegistryLookups(() => release.promise);
    const lookup = reads.execute('private', ['private'], 'browser');
    const expire = Promise.allSettled([stale, lookup]);
    await vi.advanceTimersByTimeAsync(2001);
    expect((await expire).every(i => i.status === 'rejected')).toBe(true);
    expect(events).toEqual(['readerExpired', 'lookupExpired']);
    release.resolve();
    await Promise.all(held);
  });
});
