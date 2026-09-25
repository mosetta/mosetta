// HeadChannel counter semantics in isolation: the stabilized zero, cancellation
// by increments, the guard force-resolve, and the keyed collector. The renderer integration
// (Suspense inside <head> on react AND preact) stays in the integration suite (test/ssrHead.mjs).
import { describe, expect, it } from 'vitest';
import { HeadChannel } from '../../server/src/ssr/headChannel';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('HeadChannel stabilized zero', () => {
  it('a channel with no actions settles on the next macrotask after first use', async () => {
    const ch = new HeadChannel(1000);
    const settled = ch.waitSettled();
    expect(ch.settled).toBe(false);
    await settled;
    expect(ch.settled).toBe(true);
    expect(ch.forced).toBe(false);
  });

  it('a pending action holds the settle until completed', async () => {
    const ch = new HeadChannel(1000);
    ch.beginAction();
    void ch.waitSettled();
    await tick();
    expect(ch.settled).toBe(false); // the armed zero-check was cancelled by the increment
    ch.completeAction();
    await tick();
    expect(ch.settled).toBe(true);
  });

  it('a synchronous cascade increment cancels the armed zero-check', async () => {
    const ch = new HeadChannel(1000);
    void ch.waitSettled();
    ch.beginAction();
    // retry render: complete the parent AND discover the child in the SAME pass
    ch.completeAction(); // zero reached → check armed
    ch.beginAction(); // cascade child, synchronously → cancels the check
    await tick();
    expect(ch.settled).toBe(false);
    ch.completeAction();
    await tick();
    expect(ch.settled).toBe(true);
  });

  it('the guard force-resolves a hung action and marks forced', async () => {
    const ch = new HeadChannel(30);
    ch.beginAction(); // never completed
    await ch.waitSettled();
    expect(ch.settled).toBe(true);
    expect(ch.forced).toBe(true);
  });

  it('a natural settle is not marked forced and beats the guard', async () => {
    const ch = new HeadChannel(30);
    ch.beginAction();
    void ch.waitSettled();
    ch.completeAction();
    await ch.waitSettled();
    expect(ch.forced).toBe(false);
    await tick(40); // the guard window passes — nothing flips
    expect(ch.forced).toBe(false);
  });
});

describe('HeadChannel collector', () => {
  it('key = tag identity: last write wins, insertion order kept', () => {
    const ch = new HeadChannel(1000);
    ch.addToHead('title', 'title', {}, 'first');
    ch.addToHead('og', 'meta', { property: 'og:title', content: 'x' });
    ch.addToHead('title', 'title', {}, 'second');
    const entries = ch.entries();
    expect(entries.map(([k]) => k)).toEqual(['title', 'og']);
    expect(entries[0][1].html).toBe('second');
  });
});

describe('shipped settings', () => {
  it('the channel keeps the last declaration per node', () => {
    const ch = new HeadChannel(1000);
    ch.shipSettings('a', { v: 1 });
    ch.shipSettings('a', { v: 2 });
    expect([...ch.shipped().entries()]).toEqual([['a', { v: 2 }]]);
  });

  it('withShippedSettings replaces declared nodes and copies only the paths that change', async () => {
    const { withShippedSettings } = await import('../../server/src/ssr/shipped');
    const untouched = { id: 'b', settings: { x: 1 }, children: [] };
    const tree = { id: 'root', children: [{ id: 'a', settings: { keep: 1, drop: 2 }, children: [] }, untouched] };
    const out = withShippedSettings(tree, new Map([['a', { keep: 1 }]]));
    expect(out.children[0].settings).toEqual({ keep: 1 });
    expect(out.children[1]).toBe(untouched);
    expect(tree.children[0].settings).toEqual({ keep: 1, drop: 2 });
    expect(withShippedSettings(tree, new Map())).toBe(tree);
  });
});
