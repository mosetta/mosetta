import { afterEach, describe, expect, it, vi } from 'vitest';
import { RefreshWindow } from '../src/refreshWindow';

afterEach(() => vi.useRealTimers());

describe('request-local waiting for cache refresh', () => {
  it('bounds waiters and never lets a timed-out fallback overwrite the active fill', async () => {
    vi.useFakeTimers();
    const gate = new RefreshWindow();
    const hold = Promise.withResolvers<void>();
    const first = gate.load('a', false, async current => {
      await hold.promise;
      return current();
    });
    const waiting = Array.from({ length: 256 }, () => {
      const waiter = gate.wait('a');
      if (!waiter) throw new Error('Expected an independent timer');
      return waiter;
    });
    expect(waiting.every(Boolean)).toBe(true);
    expect(gate.wait('a')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all(waiting);
    expect(await gate.load('a', false, current => Promise.resolve(current()))).toBe(false);
    hold.resolve();
    expect(await first).toBe(true);
    expect(gate.wait('a')).toBeUndefined();
  });

  it('bounds abandoned markers and prevents late publication after reclamation', async () => {
    vi.useFakeTimers();
    const gate = new RefreshWindow();
    const hold = Promise.withResolvers<void>();
    const loads = Array.from({ length: 512 }, (_, i) => gate.load(String(i), false, async current => {
      await hold.promise;
      return current();
    }));
    const probe = () => gate.load('new', false, current => Promise.resolve(current()));
    expect(await probe()).toBe(false);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await probe()).toBe(true);
    hold.resolve();
    expect((await Promise.all(loads)).some(Boolean)).toBe(false);
  });
});
