// Store capabilities (ADR-0046): an isolate reaches a store through a stub the host granted,
// never through its keys. The host side checks every key and the granted mode; the isolate side
// sees a provider entry naming the stub, and nothing of what is behind it.
import { describe, expect, it } from 'vitest';
import {
  CapabilityError,
  capabilityView,
  parseStoreConnectors,
  ConnectorHandle,
  safeStoreKey,
  StoreCapabilityCore,
} from '../../provider/src/provider';
import type { ICapabilityGrant, IStoreConnector, IStoreCapability } from '../../provider/src/provider';

const SECRET = { accessKeyId: 'AKIA-TEST', secretAccessKey: 'shh-very-secret' };
const content: IStoreConnector = {
  name: 'content', store: 'content', intent: 'read-write',
  connector: { transport: 's3', endpoint: 'https://r2.example.com/', bucket: 'shared', prefix: 'acme/', credentials: SECRET },
};
const cdn: IStoreConnector = { name: 'cdn', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.example.com/acme/' } };

/** a fetch that records what it was asked and answers 200 */
function recordingFetch() {
  const calls: { method: string; url: string; signed: boolean }[] = [];
  const fetchImpl = ((url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ method: init.method ?? 'GET', url, signed: headers.has('authorization') });
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('safeStoreKey: nothing leaves the granted folder', () => {
  it('accepts plain keys and escaped segments (a publish marker is encodeURIComponent(route)~…)', () => {
    expect(safeStoreKey('pages/home/page.json')).toBe('pages/home/page.json');
    expect(safeStoreKey('pages/published/%2Fblog%2F%7Bslug%7D~blog~1')).toBeTruthy();
    expect(safeStoreKey('media/a.b.c.png')).toBeTruthy();
  });

  it('refuses a literal dot segment — a URL parser folds it away, out of the prefix', () => {
    for (const key of ['../other/x', 'pages/../../other/x', 'a/./b', './a']) {
      expect(() => safeStoreKey(key), key).toThrow(CapabilityError);
    }
  });

  it('refuses absolute keys, empty segments, backslashes and control characters', () => {
    for (const key of ['/etc/x', 'a//b', 'a\\..\\b', 'a\u0000b', '']) {
      expect(() => safeStoreKey(key), JSON.stringify(key)).toThrow(CapabilityError);
    }
  });

  it('lets a listing prefix be empty or end with a slash', () => {
    expect(safeStoreKey('', { allowEmpty: true })).toBe('');
    expect(safeStoreKey('pages/', { allowTrailingSlash: true })).toBe('pages/');
    expect(() => safeStoreKey('../', { allowTrailingSlash: true })).toThrow(CapabilityError);
  });
});

describe('StoreCapabilityCore: the host side', () => {
  it('signs inside the provider folder — the isolate never names the bucket or the prefix', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const core = new StoreCapabilityCore({ provider: content, mode: 'read' }, fetchImpl);
    await core.get('pages/home/page.json');
    expect(calls[0]).toEqual({ method: 'GET', url: 'https://r2.example.com/shared/acme/pages/home/page.json', signed: true });
  });

  it('a read grant refuses writes and deletes, before any request is made', () => {
    const { calls, fetchImpl } = recordingFetch();
    const core = new StoreCapabilityCore({ provider: content, mode: 'read' }, fetchImpl);
    expect(() => core.put('pages/x.json', '{}')).toThrow(/read-only/);
    expect(() => core.delete('pages/x.json')).toThrow(/read-only/);
    expect(calls).toHaveLength(0);
  });

  it('a read-write grant writes', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const core = new StoreCapabilityCore({ provider: content, mode: 'read-write' }, fetchImpl);
    await core.put('pages/x.json', '{}');
    expect(calls[0].method).toBe('PUT');
  });

  it('a published-only grant neither reads nor lists a draft; everything published stays readable', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const core = new StoreCapabilityCore({ provider: content, mode: 'read', published: true }, fetchImpl);
    expect(() => core.get('pages/home/drafts/d1.json')).toThrow(/drafts are not granted/);
    expect(() => core.conditionalGet('prefabs/frame/drafts/d2.json', null)).toThrow(CapabilityError);
    expect(calls, 'refused before any request').toHaveLength(0);
    await core.get('pages/home/versions/2.json');
    await core.get('pages/drafts/page.json'); // a page NAMED drafts is not a draft
    expect(calls.map((c) => c.url)).toEqual([
      'https://r2.example.com/shared/acme/pages/home/versions/2.json',
      'https://r2.example.com/shared/acme/pages/drafts/page.json',
    ]);
    const listing = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${['pages/home/page.json', 'pages/home/drafts/d1.json', 'pages/home/versions/2.json']
      .map((k) => `<Contents><Key>acme/${k}</Key><Size>2</Size><ETag>"e"</ETag></Contents>`).join('')}</ListBucketResult>`;
    const lister = new StoreCapabilityCore({ provider: content, mode: 'read', published: true },
      () => Promise.resolve(new Response(listing, { status: 200 })));
    expect((await lister.list('pages/')).map((o) => o.key), 'a listing leaves the drafts out').toEqual(['pages/home/page.json', 'pages/home/versions/2.json']);
  });

  it('refuses an escaping key before any request is made', () => {
    const { calls, fetchImpl } = recordingFetch();
    const core = new StoreCapabilityCore({ provider: content, mode: 'read-write' }, fetchImpl);
    expect(() => core.get('../../cabinet/config.json')).toThrow(CapabilityError);
    expect(calls).toHaveLength(0);
  });
});

describe('capabilityView: what an isolate may see of the registry', () => {
  const grants: ICapabilityGrant[] = [];
  const view = capabilityView([cdn, content], 'read', (grant) => {
    grants.push(grant);
    return { stub: grant.provider.name };
  });

  it('keeps web entries (an address, no secret) and turns keyed entries into capability references', () => {
    expect(view.providers[0]).toEqual(cdn);
    expect(view.providers[1].connector).toEqual({ transport: 'capability', binding: 'STORE_1' });
    expect(view.bindings).toEqual({ STORE_1: { stub: 'content' } });
  });

  it('carries no key: the serialized view has neither the key id nor the secret', () => {
    const wire = JSON.stringify(view.providers);
    expect(wire).not.toContain(SECRET.accessKeyId);
    expect(wire).not.toContain(SECRET.secretAccessKey);
    expect(wire).not.toContain('r2.example.com');
  });

  it('caps the grant: a read view of a read-write store is read-only on both sides', () => {
    expect(view.providers[1].intent).toBe('read');
    expect(grants[0].mode).toBe('read');
  });

  it('a read-write view grants read-write only where the store itself allows it', () => {
    const readOnlyStore: IStoreConnector = { ...content, intent: 'read' };
    const modes: string[] = [];
    capabilityView([content, readOnlyStore], 'read-write', (grant) => {
      modes.push(grant.mode);
      return {};
    });
    expect(modes).toEqual(['read-write', 'read']);
  });
});

describe('the isolate side: a capability entry is bound to its stub', () => {
  const stub: IStoreCapability = {
    get: (key) => Promise.resolve(new Response(`got ${key}`)),
    conditionalGet: () => Promise.resolve(new Response(null, { status: 304 })),
    list: (prefix) => Promise.resolve([{ key: `${prefix}a.json`, size: 1, etag: 'e' }]),
    put: () => Promise.resolve(new Response(null, { status: 200 })),
    delete: () => Promise.resolve(new Response(null, { status: 204 })),
  };
  const wire = [{ name: 'content', store: 'content', intent: 'read', connector: { transport: 'capability', binding: 'STORE_1' } }];

  it('operations go to the stub', async () => {
    const [provider] = parseStoreConnectors(wire, { STORE_1: stub });
    const handle = new ConnectorHandle(provider);
    expect(await (await handle.get('pages/x.json')).text()).toBe('got pages/x.json');
    expect(await handle.list('pages/')).toEqual([{ key: 'pages/a.json', size: 1, etag: 'e' }]);
  });

  it('a capability without its stub is no provider at all', () => {
    expect(parseStoreConnectors(wire, {})).toEqual([]);
    expect(parseStoreConnectors(wire)).toEqual([]);
  });

  it('the bound entry serializes as plain data — the stub never travels with it', () => {
    const [provider] = parseStoreConnectors(wire, { STORE_1: stub });
    expect(JSON.parse(JSON.stringify(provider))).toEqual(wire[0]);
  });

  it('a read capability entry cannot select writes', () => {
    const [provider] = parseStoreConnectors(wire, { STORE_1: stub });
    expect(() => new ConnectorHandle(provider).put('x.json', '{}')).toThrow(/does not support "put"/);
  });
});
