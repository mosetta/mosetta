// The mounter's mechanism (editor/modules/content/mountedTree.ts) — testable at all BECAUSE it is
// a plain service, not a react effect (code-conventions §7a). What is pinned here is the keeping
// of ONE application: when a spec re-renders it, what makes it start over, and that a show which
// lost its turn — to a newer show, a cancel or a dispose — mounts nothing, no matter when its
// modules arrive.
import { describe, expect, it } from 'vitest';
import { HOST_FALLBACK, MountedTree } from '../../editor/modules/content/mountedTree';
import type { IMountSpec } from '../../editor/modules/content/mountedTree';
import type { IModulesHolder, IMountPreview } from '../../runtime/src/client/tokens';
import type { IModuleTreeNode } from '../../core/src/core';

interface IMountLog {
  mounts: { element: HTMLElement; tree: IModuleTreeNode; host?: Record<string, unknown> }[];
  renders: IModuleTreeNode[];
  unmounts: number;
}

/** a root module that only writes down what was asked of it */
function fakeRoot(): { module: unknown; log: IMountLog } {
  const log: IMountLog = { mounts: [], renders: [], unmounts: 0 };
  const module = {
    Component: () => null,
    mount: (element: HTMLElement, options: { tree: IModuleTreeNode; host?: Record<string, unknown> }) => {
      log.mounts.push({ element, ...options });
      return {
        render: (tree: IModuleTreeNode) => log.renders.push(tree),
        unmount: () => {
          log.unmounts += 1;
        },
      };
    },
  };
  return { module, log };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** modules by reference; a value may be a promise to hold a load open */
function fakeHolder(modules: Record<string, unknown>): IModulesHolder & { asked: string[] } {
  const asked: string[] = [];
  const reference = { namespace: 'test', type: 'component', name: 'fake', version: '0.0.1' };
  return {
    asked,
    getModule: (id: string) => ({ reference, module: modules[id] }),
    loadModule: async (id: string) => {
      asked.push(id);
      return { reference, module: await modules[id] };
    },
  };
}

const element = () => ({}) as HTMLElement;
const tree = (id: string): IModuleTreeNode => ({ id, reference: 'root', children: [] });
const spec = (rootReference: string, id: string, host?: Record<string, unknown>): IMountSpec => ({ rootReference, tree: tree(id), ...(host ? { host } : {}) });

describe('MountedTree', () => {
  it('mounts once, and a next spec with the same root is a render, not a second application', async () => {
    const { module, log } = fakeRoot();
    const mounted = new MountedTree(fakeHolder({ root: module, [HOST_FALLBACK]: {} }));
    const el = element();
    const contracts = { settingsDraft: {} };

    expect(await mounted.show(spec('root', 'first', contracts), () => el)).toBe(true);
    expect(log.mounts).toHaveLength(1);
    expect(log.mounts[0].element).toBe(el);
    expect(log.mounts[0].host).toBe(contracts);

    expect(await mounted.show(spec('root', 'second', contracts), () => el)).toBe(true);
    expect(log.mounts, 'no second application').toHaveLength(1);
    expect(log.renders.map((t) => t.id)).toEqual(['second']);
  });

  it('different host contracts start a new application — contracts are read once, at mount', async () => {
    const { module, log } = fakeRoot();
    const mounted = new MountedTree(fakeHolder({ root: module, [HOST_FALLBACK]: {} }));
    const el = element();
    await mounted.show(spec('root', 'first', { settingsDraft: {} }), () => el);
    const swapped = { settingsDraft: {} };
    await mounted.show(spec('root', 'second', swapped), () => el);
    expect(log.unmounts).toBe(1);
    expect(log.mounts).toHaveLength(2);
    expect(log.mounts[1].host).toBe(swapped);
  });

  it('a different preview declaration starts a new application — services register at container birth', async () => {
    const { module, log } = fakeRoot();
    const mounted = new MountedTree(fakeHolder({ root: module, [HOST_FALLBACK]: {} }));
    const el = element();
    const plain: IMountPreview = { type: 'palette' };
    await mounted.show({ ...spec('root', 'first'), preview: plain }, () => el);
    await mounted.show({ ...spec('root', 'second'), preview: plain }, () => el);
    expect(log.mounts, 'the same declaration keeps the application').toHaveLength(1);
    const arranged: IMountPreview = { type: 'palette', services: [class Arranged {}] };
    await mounted.show({ ...spec('root', 'third'), preview: arranged }, () => el);
    expect(log.unmounts).toBe(1);
    expect(log.mounts).toHaveLength(2);
  });

  it('preloads the fallback alongside the root — the renderer reads it without loading', async () => {
    const { module } = fakeRoot();
    const holder = fakeHolder({ root: module, [HOST_FALLBACK]: {} });
    const mounted = new MountedTree(holder);
    await mounted.show(spec('root', 'page'), element);
    expect(holder.asked).toContain(HOST_FALLBACK);
  });

  it('a different root — a provider on another binding — starts a new application', async () => {
    const a = fakeRoot();
    const b = fakeRoot();
    const mounted = new MountedTree(fakeHolder({ a: a.module, b: b.module, [HOST_FALLBACK]: {} }));
    const el = element();
    await mounted.show(spec('a', 'first'), () => el);
    await mounted.show(spec('b', 'second'), () => el);
    expect(a.log.unmounts).toBe(1);
    expect(b.log.mounts).toHaveLength(1);
  });

  it('a replaced element starts over too — the old application was writing into a detached node', async () => {
    const { module, log } = fakeRoot();
    const mounted = new MountedTree(fakeHolder({ root: module, [HOST_FALLBACK]: {} }));
    await mounted.show(spec('root', 'first'), element);
    const swapped = element();
    await mounted.show(spec('root', 'second'), () => swapped);
    expect(log.unmounts).toBe(1);
    expect(log.mounts).toHaveLength(2);
    expect(log.mounts[1].element).toBe(swapped);
  });

  it('a show that lost its turn mounts nothing, no matter when its modules arrive', async () => {
    const slow = fakeRoot();
    const fast = fakeRoot();
    const gate = deferred<unknown>();
    const mounted = new MountedTree(fakeHolder({ slow: gate.promise, fast: fast.module, [HOST_FALLBACK]: {} }));
    const el = element();

    const first = mounted.show(spec('slow', 'stale'), () => el);
    const second = mounted.show(spec('fast', 'current'), () => el);
    expect(await second).toBe(true);
    gate.resolve(slow.module);
    expect(await first, 'superseded — resolves false instead of mounting').toBe(false);
    expect(slow.log.mounts).toHaveLength(0);
    expect(fast.log.unmounts, 'and the current application was not torn down').toBe(0);
  });

  it('cancel and dispose take the turn as well, and dispose unmounts', async () => {
    const { module, log } = fakeRoot();
    const gate = deferred<unknown>();
    const mounted = new MountedTree(fakeHolder({ root: gate.promise, ready: module, [HOST_FALLBACK]: {} }));
    const el = element();

    const cancelled = mounted.show(spec('root', 'page'), () => el);
    mounted.cancel();
    gate.resolve(module);
    expect(await cancelled).toBe(false);
    expect(log.mounts).toHaveLength(0);

    await mounted.show(spec('ready', 'page'), () => el);
    mounted.dispose();
    expect(log.unmounts).toBe(1);
  });

  it('an element gone by the time the modules arrive is a quiet no, not a mount into nowhere', async () => {
    const { module, log } = fakeRoot();
    const gate = deferred<unknown>();
    const mounted = new MountedTree(fakeHolder({ root: gate.promise, [HOST_FALLBACK]: {} }));
    let el: HTMLElement | null = element();

    const shown = mounted.show(spec('root', 'page'), () => el);
    el = null;
    gate.resolve(module);
    expect(await shown).toBe(false);
    expect(log.mounts).toHaveLength(0);
  });

  it('a root that cannot mount is a CURRENT failure — and only a current one rejects', async () => {
    const mounted = new MountedTree(fakeHolder({ dumb: {}, [HOST_FALLBACK]: {} }));
    await expect(mounted.show(spec('dumb', 'page'), element)).rejects.toThrow('cannot mount');

    const gate = deferred<unknown>();
    const late = new MountedTree(fakeHolder({ dumb: gate.promise, [HOST_FALLBACK]: {} }));
    const superseded = late.show(spec('dumb', 'page'), element);
    late.cancel();
    gate.resolve({});
    expect(await superseded, 'a superseded failure concerns no one').toBe(false);
  });
});
