import { afterEach, describe, expect, it, vi } from 'vitest';
import { FactoryGate } from '../../server/src/FactoryGate';
import { LineRunner } from '../../server/src/factory/lineRunner';
import { SiteKnowledge } from '../../server/src/factory/siteKnowledge';
import { StoreResolver } from '../../server/src/factory/shared';
import { StoreConnectors } from '../../stores/src/stores';
import { ISOLATE_ENTRY_MODULE, storesFromSingleOrigin } from '../../router/src/core/core';
import { CODE_IO_BINDING } from '../../server-action/src/core/core';
import type { ICallerFetch } from '../../server-action/src/core/core';
import type { IWorkerLoader } from '../../server/src/types';
import type { IGrants } from '../../server/src/factory/shared';

afterEach(() => vi.restoreAllMocks());
const code: ICallerFetch = { fetch: () => Promise.resolve(new Response('private')) };
const request = () => new Request('https://api.test/api/server-action/module/push', { method: 'POST' });
describe('CodeIo private invocation and response policy', () => {
  it('delivers fresh CODE_IO ports to warmed action code and null to unqualified/render invocations', async () => {
    const built = new Map<string, Promise<unknown>>(), deliveries: unknown[] = [];
    const loader: IWorkerLoader = { get(name, factory) {
      if (!built.has(name)) built.set(name, Promise.resolve(factory()));
      return { getEntrypoint(_entry, options) {
        return { fetch: () => {
          deliveries.push(options?.props.bindings); return Promise.resolve(new Response('ok'));
        } };
      } };
    } };
    const runner = new LineRunner(loader, 'code-slot', fetch, null, new SiteKnowledge(0));
    const resolver = new StoreResolver(new StoreConnectors([]), storesFromSingleOrigin('https://code.test/'), fetch);
    const source = 'export default {fetch(){return new Response("ok")}}';
    const instruction = { cacheId: 'sa:code', modules: {}, sources: { [ISOLATE_ENTRY_MODULE]: source }, data: { [CODE_IO_BINDING]: 'forged cached metadata' } };
    const grants: IGrants = { store: () => null, secrets: null, database: null, actions: [], actionsKey: null, outbound: null, callerOutbound: null };
    await runner.runLine(instruction, request(), resolver, 'fixed', 'epoch', [], { ...grants, code });
    await runner.runLine(instruction, request(), resolver, 'fixed', 'epoch', [], grants);
    await runner.runLine({ ...instruction, cacheId: 'site:render' }, request(), resolver, 'fixed', 'epoch', [], { ...grants, code });
    expect(built.size).toBe(2);
    expect(deliveries.map((one) => (one as Record<string, unknown>)[CODE_IO_BINDING])).toEqual([code, null, null]);
    const warm = await built.values().next().value as { env?: Record<string, unknown> };
    expect(warm.env?.[CODE_IO_BINDING]).not.toBe(code);
  });
  it('retains no-store at the outer Factory response after the SDK has parsed the private backend', async () => {
    const gate = new FactoryGate(null, 'https://code.test/');
    // Router/loader are independent here; this case verifies the actual outer policy branch.
    const internal = gate as unknown as { siteAsked(): Promise<unknown>; lineFor(): Promise<unknown>; answer(): Promise<Response> };
    vi.spyOn(internal, 'siteAsked').mockResolvedValue({ resolver: { locate: () => ({ url: 'https://code.test/private.js' }) } });
    vi.spyOn(internal, 'lineFor').mockResolvedValue({ iso: { cacheId: 'sa:code', modules: { [ISOLATE_ENTRY_MODULE]: { store: 'provider-private', path: 'private.js' } } }, endpointWord: null });
    vi.spyOn(internal, 'answer').mockImplementation(() => Promise.resolve(new Response('SDK result', { headers: { 'cache-control': 'public, max-age=1' } })));
    const privateReply = await gate.fetch(request(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, (selected) => Promise.resolve({ request: selected, code }));
    expect(privateReply.headers.get('cache-control')).toBe('private, no-store');
    const anonymous = await gate.fetch(request(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, (selected) => Promise.resolve({ request: selected, code: null }));
    expect(anonymous.headers.get('cache-control')).toBe('public, max-age=1');
  });
});
