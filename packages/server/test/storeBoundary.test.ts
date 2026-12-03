import { describe, expect, it } from 'vitest';
import { createStoreCapability, storeGrantFor } from '../src/storeGrant';
import { capabilityRefs } from '../src/siteComposition';
import { sriOf } from '../src/factory/shared';
import type { ICapabilityGrant, IStoreConnector } from '../../stores/src/stores';

const request = new Request('https://site.test/');
const content: ICapabilityGrant = { mode: 'read-write', provider: { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 'web', url: 'https://content.test/' } } };
const code: ICapabilityGrant = { mode: 'read-write', provider: { name: 'code', store: 'private-code', intent: 'read-write', connector: { transport: 'web', url: 'https://code.test/' } } };
const key = '@acme/shop@1.0.0/booking/booking.server.mjs';
describe('trusted host store issuance', () => {
  it('denies action content reads and writes without a native Root reader, including read-write grants', async () => {
    let calls = 0; const cap = createStoreCapability(storeGrantFor(content, request, 'action'), () => {
      calls++; return Promise.resolve(new Response('secret'));
    });
    expect((await cap.get('pages/article/drafts/d-000001.json')).status).toBe(404);
    expect(await cap.list('')).toEqual([]);
    expect(() => cap.put('pages/article/page.json', '{}')).toThrow(); expect(() => cap.delete('pages/article/page.json')).toThrow(); expect(calls).toBe(0);
  });
  it('uses the private finite read port and preserves target/ETag without permitting writes', async () => {
    const calls: Request[] = []; const port = { fetch: (request: Request) => {
      calls.push(request); return Promise.resolve(new Response('managed', { headers: { etag: 'v1', 'x-mosetta-resource-target': '{"resourceId":"a","incarnation":"b","accessVersion":1}' } }));
    } };
    const cap = createStoreCapability(storeGrantFor(content, request, 'action', [], port));
    const response = await cap.conditionalGet('pages/article/page.json', 'v0'); expect(await response.text()).toBe('managed'); expect(response.headers.get('etag')).toBe('v1');
    expect(await calls[0].json()).toEqual({ providerKey: 'host', key: 'pages/article/page.json', etag: 'v0' }); expect(() => cap.put('notes.json', 'x')).toThrow();
  });
  it.each(['action', 'public', 'preview'] as const)('admits only exact materialized immutable bytes in %s without identity or Common read', async (view) => {
    const body = 'verified source'; let calls = 0; const pin = { providerKey: 'host', store: 'private-code' as const, key, sourceUrl: 'https://code.test/' + key, integrity: await sriOf(body) };
    const cap = createStoreCapability(storeGrantFor(code, request, view, [pin]), () => {
      calls++; return Promise.resolve(new Response(body));
    });
    expect(await (await cap.get(key)).text()).toBe(body); expect((await cap.get('head/source.ts')).status).toBe(404); expect((await cap.get('@acme/shop@1.0.0/other/other.server.mjs')).status).toBe(404);
    expect(await cap.list('@acme/shop@1.0.0/')).toEqual([]); expect(() => cap.put(key, body)).toThrow(); expect(() => cap.delete(key)).toThrow(); expect(calls).toBe(1);
  });
  it.each(['providerKey', 'sourceUrl', 'store'] as const)('rejects a materialized %s mismatch before physical fetch', async (field) => {
    let calls = 0; const pin = { providerKey: 'host', store: 'private-code' as 'private-code' | 'public-code', key, sourceUrl: 'https://code.test/' + key, integrity: await sriOf('source') };
    if (field === 'store') pin.store = 'public-code'; else pin[field] = 'foreign';
    const cap = createStoreCapability(storeGrantFor(code, request, 'action', [pin]), () => {
      calls++; return Promise.resolve(new Response('source'));
    });
    expect((await cap.get(key)).status).toBe(404); expect(calls).toBe(0);
  });
  it('refuses changed physical bytes even under the exact previously admitted source URL', async () => {
    const cap = createStoreCapability(storeGrantFor(code, request, 'action', [{ providerKey: 'host', store: 'private-code', key, sourceUrl: 'https://code.test/' + key, integrity: await sriOf('original') }]), () => Promise.resolve(new Response('substituted')));
    await expect(cap.get(key)).rejects.toThrow('integrity mismatch');
  });
  it('puts web code stores behind native capabilities while conserving business web connector data', () => {
    const business = { name: 'app', store: 'media', intent: 'read-write', connector: { transport: 'web', url: 'https://business.test/' } } as IStoreConnector;
    const refs = capabilityRefs([content.provider, code.provider, business]);
    expect(refs[0].connector.transport).toBe('capability'); expect(refs[1].connector.transport).toBe('capability'); expect(refs[2]).toBe(business);
  });
});
