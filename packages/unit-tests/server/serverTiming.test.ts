// Server-Timing: each layer measures its steps and puts them in front of what the layer below said.
import { describe, expect, it } from 'vitest';
import { ServerTiming, withServerTiming } from '../../server/src/serverTiming';

describe('ServerTiming', () => {
  it('measures steps and keeps the timings of the layer below', async () => {
    const timing = new ServerTiming();
    expect(await timing.measure('route', () => Promise.resolve(42))).toBe(42);
    timing.add('cache', 3.4, 'hit "edge"');
    const below = new Response('ok', { headers: { 'server-timing': 'render;dur=7' } });
    const out = withServerTiming(below, timing);
    expect(out.headers.get('server-timing')).toMatch(/^route;dur=\d+, cache;dur=3;desc="hit edge", render;dur=7$/);
    expect(await out.text()).toBe('ok');
  });

  it('a failed step is measured too, and the failure goes on', async () => {
    const timing = new ServerTiming();
    await expect(timing.measure('epoch', () => Promise.reject(new Error('down')))).rejects.toThrow('down');
    expect(timing.header()).toMatch(/^epoch;dur=\d+$/);
  });
});
