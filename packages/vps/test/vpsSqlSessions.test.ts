import { afterEach, describe, expect, it, vi } from 'vitest';
import { VpsSqlSessions } from '../src/vpsSqlSessions';

function held(pool: VpsSqlSessions, name?: string) {
  const wait = Promise.withResolvers<void>();
  const start = vi.fn(() => wait.promise);
  const done = pool.run(name, start);
  return { start, done, release: wait.resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('native SQL session admission', () => {
  it('reserves four slots for writers and grants the oldest eligible request without head of line blocking', async () => {
    const pool = new VpsSqlSessions();
    const reads = Array.from({ length: 4 }, () => held(pool));
    const first = held(pool);
    const second = held(pool);
    const writes = Array.from({ length: 4 }, (_, i) => held(pool, 'db' + i));
    expect(writes.every(w => w.start.mock.calls.length === 1)).toBe(true);
    const blocked = held(pool, 'db0');
    const independent = held(pool, 'db4');
    expect([first, second, blocked, independent].every(w => !w.start.mock.calls.length)).toBe(true);
    writes[2].release();
    await writes[2].done;
    expect(independent.start).toHaveBeenCalledOnce();
    expect(blocked.start).not.toHaveBeenCalled();
    reads[0].release();
    await reads[0].done;
    await vi.waitFor(() => expect(first.start).toHaveBeenCalledOnce());
    expect(second.start).not.toHaveBeenCalled();
    writes[0].release();
    await writes[0].done;
    expect(blocked.start).toHaveBeenCalledOnce();
    const all = [...reads, ...writes, first, second, blocked, independent];
    for (const pending of all) pending.release();
    await Promise.all(all.map(w => w.done));
    expect(second.start).toHaveBeenCalledOnce();
  });

  it('bounds reads independently, removes cancelled and overdue work and releases failed leases', async () => {
    vi.useFakeTimers();
    const pool = new VpsSqlSessions();
    const readers = Array.from({ length: 4 }, () => held(pool));
    const work = vi.fn(() => Promise.resolve());
    const cancel = new AbortController();
    const pending = pool.run(undefined, work, cancel.signal);
    const waiting = Array.from({ length: 63 }, () => pool.run(undefined, work));
    await expect(pool.run(undefined, work)).rejects.toThrow(/queue full/);
    await expect(pool.run('db', () => Promise.resolve(5))).resolves.toBe(5);
    cancel.abort();
    await expect(pending).rejects.toThrow(/wait ended/);
    await expect(pool.run(undefined, work, cancel.signal)).rejects.toThrow(/cancelled/);
    waiting.push(pool.run(undefined, work));
    const expired = Promise.allSettled(waiting);
    await vi.advanceTimersByTimeAsync(2_001);
    expect((await expired).every(r => r.status === 'rejected')).toBe(true);
    const error = new Error('user failure');
    const failed = pool.run(undefined, () => Promise.reject(error));
    const follow = pool.run(undefined, work);
    readers[0].release();
    await expect(failed).rejects.toBe(error);
    await follow;
    expect(work).toHaveBeenCalledOnce();
    for (const r of readers) r.release();
    await Promise.all(readers.map(r => r.done));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns a reserved slot if an abort wins after selection and before invoking user code', async () => {
    const pool = new VpsSqlSessions();
    const readers = Array.from({ length: 4 }, () => held(pool));
    const cancel = new AbortController();
    const work = vi.fn(() => Promise.resolve());
    const pending = pool.run(undefined, work, cancel.signal);
    const next = pool.run(undefined, () => Promise.resolve(42));
    readers[0].release();
    await readers[0].done;
    cancel.abort();
    await expect(pending).rejects.toThrow(/wait ended/);
    await expect(next).resolves.toBe(42);
    expect(work).not.toHaveBeenCalled();
    for (const r of readers) r.release();
    await Promise.all(readers.map(r => r.done));
  });
});
