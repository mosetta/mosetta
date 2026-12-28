import { afterEach, describe, expect, it, vi } from 'vitest';
import { ISOLATE_ENTRY_MODULE, storesFromSingleOrigin } from '../../router/src/core/core';
import type { IArtifactRef, ILineInstruction } from '../../router/src/core/core';
import { StoreConnectors } from '../../stores/src/stores';
import { LineRunner } from '../src/factory/lineRunner';
import { SiteKnowledge } from '../src/factory/siteKnowledge';
import { StoreResolver, sriOf } from '../src/factory/shared';
import type { IGrants, ILocated } from '../src/factory/shared';
import type { IResponseCache, IWorkerCode, IWorkerLoader } from '../src/types';
import { PERSONAL_MEMORY_BINDING, PLATFORM_BINDING } from '../../server-action/src/core/core';
import type { ICallerFetch } from '../../server-action/src/core/core';

const ORIGIN = 'https://code.test';
const URL_A = ORIGIN + '/a/memory.js';
const URL_B = ORIGIN + '/b/memory.js';
const CODE_A = 'export default {fetch(){return new Response("first")}}';
const CODE_B = 'export default {fetch(){return new Response("second")}}';
const request = () => new Request('https://site.test/api/server-action/memory/read', { method: 'POST', body: '{}' });
afterEach(() => vi.restoreAllMocks());

class ChangingResolver extends StoreResolver {
  code = CODE_A;

  url = URL_A;

  readonly reads = vi.fn(() => Promise.resolve(new Response(this.code)));

  constructor() {
    super(new StoreConnectors([]), storesFromSingleOrigin(ORIGIN), fetch);
  }

  override locate(ref: IArtifactRef): ILocated {
    return { url: this.url, integrity: ref.integrity, read: this.reads };
  }
}

function world(cache: IResponseCache | null = null, supportsContextPolicy = true) {
  const resolver = new ChangingResolver();
  const materialized = new Map<string, Promise<IWorkerCode>>();
  const created: string[] = [];
  const loaded: IWorkerCode[] = [];
  const policies: unknown[] = [];
  const deliveries: Record<string, unknown>[] = [];
  const stub = (selected: Promise<IWorkerCode>): ReturnType<IWorkerLoader['get']> => ({
    getEntrypoint(_name, options) {
      return { async fetch() {
        const built = await selected;
        const bindings = options?.props.bindings;
        if (!bindings || typeof bindings !== 'object') throw new Error('Expected invocation bindings');
        const copied = { ...bindings };
        policies.push(options?.props.contextPolicy);
        deliveries.push(copied);
        return Response.json({ source: built.modules[ISOLATE_ENTRY_MODULE], cachedPersonal: built.env?.[PERSONAL_MEMORY_BINDING],
          cachedPlatform: built.env?.[PLATFORM_BINDING] });
      } };
    },
  });
  const loader: IWorkerLoader = {
    supportsContextPolicy,
    get(name, factory) {
      let code = materialized.get(name);
      if (!code) {
        created.push(name); code = Promise.resolve(factory()); materialized.set(name, code);
      }
      return stub(code);
    },
    load(code) {
      loaded.push(code);
      return stub(Promise.resolve(code));
    },
  };
  const runner = new LineRunner(loader, 'source-review', fetch, cache, new SiteKnowledge(0));
  const grants: IGrants = { store: () => null, secrets: null, database: null, actions: [], actionsKey: null, outbound: null, callerOutbound: null };
  const instruction = (integrity?: string): ILineInstruction => ({ cacheId: 'sa:memory', modules: {
    [ISOLATE_ENTRY_MODULE]: { store: 'provider-private', path: 'memory.js', ...(integrity ? { integrity } : {}) },
  }, data: { [PERSONAL_MEMORY_BINDING]: 'forged static personal', [PLATFORM_BINDING]: 'forged static platform' } });
  const run = (iso: ILineInstruction, own = grants) => runner.runLine(iso, request(), resolver, 'fixed', 'same-epoch', [], own);
  return { resolver, runner, created, loaded, policies, deliveries, grants, instruction, run };
}

describe('source identity and pinned artifact materialization', () => {
  it('applies the invocation policy to cached code and retires earlier generations', async () => {
    const f = world();
    const iso = f.instruction(await sriOf(CODE_A));
    const invoke = (policy: 'isolated' | 'reusable', revision: number) => f.run(iso, {
      ...f.grants, runtimeContext: () => Promise.resolve({ policy, revision }),
    });
    for (const [policy, rev] of [['reusable', 0], ['isolated', 1], ['isolated', 1], ['reusable', 2]] as const) {
      expect((await invoke(policy, rev)).status).toBe(200);
    }
    expect(f.created).toHaveLength(3);
    expect(f.policies).toEqual(['reusable', 'isolated', 'isolated', 'reusable']);
    for (const bindings of f.deliveries) expect(bindings).not.toHaveProperty('contextPolicy');
  });

  it('fails before dispatch if policy lookup or requested isolation is unavailable', async () => {
    const f = world(null, false);
    const denied = await f.run(f.instruction(), { ...f.grants, runtimeContext: () => Promise.resolve({ policy: 'isolated', revision: 1 }) });
    expect(denied.status).toBe(503);
    const unavailable = await f.run(f.instruction(), { ...f.grants, runtimeContext: () => Promise.reject(new Error('database details')) });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).not.toContain('database details');
    expect(f.created).toHaveLength(0);
  });

  it('never reuses an unverified origin artifact under a later SRI requirement at the same URL/epoch', async () => {
    const f = world();
    const located = () => ({ url: URL_A, read: f.resolver.reads });
    expect(await f.runner.artifact(located(), 'same')).toBe(CODE_A);
    f.resolver.code = CODE_B;
    expect(await f.runner.artifact({ ...located(), integrity: await sriOf(CODE_B) }, 'same')).toBe(CODE_B);
    expect(f.resolver.reads).toHaveBeenCalledTimes(2);
  });

  it('rejects poisoned/stale edge bytes against the current pinned SRI before making them an artifact', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cache: IResponseCache = { match: () => Promise.resolve(new Response(CODE_A)), put: vi.fn(() => Promise.resolve()) };
    const f = world(cache);
    expect(await f.runner.artifact({ url: URL_A, integrity: await sriOf(CODE_B), read: f.resolver.reads }, 'same')).toBeNull();
    expect(f.resolver.reads).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('keeps separate edge/materialization cache entries for distinct SRI requirements', async () => {
    const stored = new Map<string, string>();
    const cache: IResponseCache = { match: (asked) => Promise.resolve(stored.has(asked.url) ? new Response(stored.get(asked.url)) : undefined),
      put: async (asked, response) => {
        stored.set(asked.url, await response.text());
      } };
    const f = world(cache);
    expect(await f.runner.artifact({ url: URL_A, integrity: await sriOf(CODE_A), read: f.resolver.reads }, 'same')).toBe(CODE_A);
    f.resolver.code = CODE_B;
    expect(await f.runner.artifact({ url: URL_A, integrity: await sriOf(CODE_B), read: f.resolver.reads }, 'same')).toBe(CODE_B);
    expect(stored.size).toBe(2);
    expect(f.resolver.reads).toHaveBeenCalledTimes(2);
  });

  it('partitions warm action code by actual resolved provider bytes and SRI, independently of a stable epoch/module id', async () => {
    const f = world();
    expect((await (await f.run(f.instruction())).json()).source).toBe(CODE_A);
    f.resolver.url = URL_B;
    f.resolver.code = CODE_B;
    expect((await (await f.run(f.instruction())).json()).source).toBe(CODE_B);
    f.resolver.code = CODE_A;
    expect((await (await f.run(f.instruction(await sriOf(CODE_A)))).json()).source).toBe(CODE_A);
    // Content-addressed keys deduplicate identical verified bytes (CODE_A vs CODE_B -> 2 workers).
    expect(f.created).toHaveLength(2);
    expect(new Set(f.created).size).toBe(2);
  });

  it('does not deliver an invocation port when actual monolith bytes fail the selected SRI', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = world();
    const personal: ICallerFetch = { fetch: () => Promise.resolve(new Response('private')) };
    const answer = await f.run(f.instruction(await sriOf(CODE_B)), { ...f.grants, personal });
    expect(answer.ok).toBe(false);
    expect(f.created).toHaveLength(0);
    expect(f.deliveries).toHaveLength(0);
  });

  it('reuses checked code while refreshing both native port slots and overriding forged cached env with null', async () => {
    const f = world();
    const personal: ICallerFetch = { fetch: () => Promise.resolve(new Response('self')) };
    const platform: ICallerFetch = { fetch: () => Promise.resolve(new Response('cabinet')) };
    const iso = f.instruction(await sriOf(CODE_A));
    expect((await f.run(iso, { ...f.grants, personal, platform })).status).toBe(200);
    expect((await f.run(iso)).status).toBe(200);
    expect(f.created).toHaveLength(1);
    expect(f.deliveries[0][PERSONAL_MEMORY_BINDING]).toBe(personal);
    expect(f.deliveries[0][PLATFORM_BINDING]).toBe(platform);
    expect(f.deliveries[1][PERSONAL_MEMORY_BINDING]).toBeNull();
    expect(f.deliveries[1][PLATFORM_BINDING]).toBeNull();
  });

  it('also partitions inline action code while keeping public render ports null', async () => {
    const f = world();
    const inline = (code: string): ILineInstruction => ({ cacheId: 'sa:inline', modules: {}, sources: { [ISOLATE_ENTRY_MODULE]: code } });
    expect((await (await f.run(inline(CODE_A))).json()).source).toBe(CODE_A);
    expect((await (await f.run(inline(CODE_B))).json()).source).toBe(CODE_B);
    expect(f.created).toHaveLength(2);
    const personal: ICallerFetch = { fetch: () => Promise.resolve(new Response()) };
    await f.run({ cacheId: 'site:engine:set', modules: {}, sources: { [ISOLATE_ENTRY_MODULE]: CODE_A } }, { ...f.grants, personal, platform: personal });
    expect(f.deliveries.at(-1)?.[PERSONAL_MEMORY_BINDING]).toBeNull();
    expect(f.deliveries.at(-1)?.[PLATFORM_BINDING]).toBeNull();
  });

  it('reuses pinned ServerAction compositions across unrelated epoch bumps while invalidating unpinned refs', async () => {
    const f = world();
    const pinned = f.instruction(await sriOf(CODE_A));
    expect((await f.runner.runLine(pinned, request(), f.resolver, 'fixed', 'epoch-1', [], f.grants)).status).toBe(200);
    expect((await f.runner.runLine(pinned, request(), f.resolver, 'fixed', 'epoch-2', [], f.grants)).status).toBe(200);
    expect(f.resolver.reads).toHaveBeenCalledTimes(1);
    expect(f.created).toHaveLength(1);

    const unpinned = f.instruction();
    expect((await f.runner.runLine(unpinned, request(), f.resolver, 'fixed', 'epoch-1', [], f.grants)).status).toBe(200);
    f.resolver.code = CODE_B;
    const afterEpoch = await f.runner.runLine(unpinned, request(), f.resolver, 'fixed', 'epoch-2', [], f.grants);
    expect(afterEpoch.status).toBe(200);
    expect((await afterEpoch.json()).source).toBe(CODE_B);
    expect(f.created).toHaveLength(2);
  });

  it('reuses content-addressed isolates for Cabinet renderers without per-request loadOnce', async () => {
    const f = world();
    const site = (version: number): ILineInstruction => ({ cacheId: `site:@mosetta/cabinet@0.0.${version}/main/ssr:set`,
      modules: {}, sources: { [ISOLATE_ENTRY_MODULE]: CODE_A } });
    for (const version of [46, 77]) {
      expect((await f.run(site(version))).status).toBe(200);
      expect((await f.run(site(version))).status).toBe(200);
    }
    expect(f.loaded).toHaveLength(0);
    expect(f.created).toHaveLength(2);
    expect(f.created[0]).toContain('@mosetta/cabinet@0.0.46/main/ssr');
    expect(f.created[1]).toContain('@mosetta/cabinet@0.0.77/main/ssr');
  });
});

it('separates caller cancellation from independent failures on a disconnected request', async () => {
  const { resolver, grants, instruction } = world();
  for (const cancelled of [true, false]) {
    const controller = new AbortController();
    const req = new Request(request(), { signal: controller.signal });
    const loader: IWorkerLoader = {
      get: () => ({ getEntrypoint: () => ({
        fetch: () => {
          const reason = new DOMException('Client disconnected', 'AbortError');
          controller.abort(reason);
          return Promise.reject(cancelled ? reason : new Error('module startup failed'));
        },
      }) }),
    };
    const runner = new LineRunner(loader, 'abort-test', fetch, null, new SiteKnowledge(0));
    const reply = await runner.runLine(instruction(), req, resolver, 'fixed', 'same-epoch', [], grants);
    expect(reply.status).toBe(cancelled ? 499 : 502);
  }
});
