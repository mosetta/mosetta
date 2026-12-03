// Provider model: operations and client safety are COMPUTED from the connector and the intent;
// the manager picks by store + required operations; handles build the connector's URLs.
import { describe, expect, it } from 'vitest';
import {
  clientProjection,
  clientSafe,
  tileHostsOf,
  PRIMARY_TILE_HOST,
  opsOf,
  parseStoreConnectors,
  StoreConnectors,
  StoreOpError,
  connectorsFromSingleOrigin,
  publicBaseOf,
  signRequest,
  verifyRequest,
} from '../src/stores';
import type { IStoreConnector } from '../src/stores';

const web = (store: IStoreConnector['store'], url = 'https://cdn.example.com/'): IStoreConnector => ({
  name: 'p', store, intent: 'read', connector: { transport: 'web', url },
});
const s3 = (store: IStoreConnector['store'], intent: IStoreConnector['intent'] = 'read'): IStoreConnector => ({
  name: 'p', store, intent, connector: { transport: 's3', endpoint: 'https://s3.example.com/', bucket: store },
});

describe('opsOf: operations are derived, not declared', () => {
  it('web = read-only without listing (hence the pages.json branch of the SPA router)', () => {
    expect([...opsOf(web('content'))].sort()).toEqual(['conditionalGet', 'get']);
  });

  it('s3 read = reads + list; s3 read-write = all five', () => {
    expect(opsOf(s3('content')).has('list')).toBe(true);
    expect(opsOf(s3('content')).has('put')).toBe(false);
    const rw = opsOf(s3('content', 'read-write'));
    expect(rw.has('put') && rw.has('delete')).toBe(true);
  });
});

describe('clientSafe / clientProjection: secrets never reach the browser by construction', () => {
  it('a web provider of public stores is safe, private-code never is', () => {
    expect(clientSafe(web('public-code'))).toBe(true);
    expect(clientSafe(web('content'))).toBe(true);
    expect(clientSafe(web('private-code'))).toBe(false);
    expect(clientSafe(s3('public-code'))).toBe(false); // an s3 connector may carry credentials
  });

  it('the client projection is a list filter', () => {
    const all = [s3('content', 'read-write'), web('public-code'), s3('private-code')];
    expect(clientProjection(all)).toEqual([web('public-code')]);
  });
});

describe('StoreConnectors.pick: picks by store + operations, not by transport', () => {
  const manager = new StoreConnectors([web('content'), s3('content', 'read-write'), s3('private-code')]);

  it('list required → the web provider of the same store is skipped', () => {
    expect(manager.pick('content', 'list')!.provider.connector.transport).toBe('s3');
  });

  it('get suffices → the first in the list (web)', () => {
    expect(manager.pick('content', 'get')!.provider.connector.transport).toBe('web');
  });

  it('no provider with the required operation → null, not an error', () => {
    expect(manager.pick('private-code', 'put')).toBeNull();
    expect(manager.pick('public-code', 'get')).toBeNull();
  });
});

describe('handle: connector URLs and refusal of unsupported operations', () => {
  const calls: { url: string; method: string }[] = [];
  const urlOf = (input: RequestInfo | URL) => {
    if (typeof input === 'string') return input;
    return input instanceof URL ? input.href : input.url;
  };
  const fake = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: urlOf(input), method: init?.method ?? 'GET' });
    return Promise.resolve(new Response('{}'));
  }) as typeof fetch;

  it('s3: <endpoint><bucket>/<key>; put/delete go out with the matching method', async () => {
    const handle = new StoreConnectors([s3('content', 'read-write')], fake).pick('content', 'put')!;
    await handle.put('pages/home/versions/1.json', '{}');
    expect(calls.at(-1)).toEqual({ url: 'https://s3.example.com/content/pages/home/versions/1.json', method: 'PUT' });
    await handle.delete('pages/home');
    expect(calls.at(-1)!.method).toBe('DELETE');
  });

  it('web: <url><key>; a write throws a SELECTION error, the network is untouched', async () => {
    const handle = new StoreConnectors([web('public-code')], fake).pick('public-code', 'get')!;
    await handle.get('modules.json');
    expect(calls.at(-1)).toEqual({ url: 'https://cdn.example.com/modules.json', method: 'GET' });
    const before = calls.length;
    expect(() => handle.put('modules.json', '{}')).toThrow(StoreOpError);
    expect(calls.length).toBe(before);
  });

  it('list parses the dev listing imitation (JSON)', async () => {
    const listFetch = (() => Promise.resolve(new Response(JSON.stringify({
      Contents: [{ Key: 'pages/home/page.json', Size: 42, ETag: '"x"' }],
    })))) as typeof fetch;
    const handle = new StoreConnectors([s3('content')], listFetch).pick('content', 'list')!;
    expect(await handle.list('pages/')).toEqual([{ key: 'pages/home/page.json', size: 42, etag: '"x"' }]);
  });

  it('list against real S3: XML ListObjectsV2 + continuation-token pagination', async () => {
    const page = (keys: string[], next: string | null) => `<?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult>
        <IsTruncated>${next ? 'true' : 'false'}</IsTruncated>
        ${keys.map((k) => `<Contents><Key>${k}</Key><Size>7</Size><ETag>&quot;e&quot;</ETag></Contents>`).join('')}
        ${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ''}
      </ListBucketResult>`;
    const urls: string[] = [];
    const xmlFetch = ((input: RequestInfo | URL) => {
      const url = urlOf(input);
      urls.push(url);
      return Promise.resolve(new Response(url.includes('continuation-token=t2')
        ? page(['pages/b &amp; c.json'], null)
        : page(['pages/a.json'], 't2')));
    }) as typeof fetch;
    const handle = new StoreConnectors([s3('content')], xmlFetch).pick('content', 'list')!;
    const keys = await handle.list('pages/');
    expect(keys.map((k) => k.key)).toEqual(['pages/a.json', 'pages/b & c.json']); // entity-unescape
    expect(keys[0].etag).toBe('"e"');
    expect(urls.length).toBe(2);
    expect(urls[0]).toContain('list-type=2');
    expect(urls[1]).toContain('continuation-token=t2');
  });

  it('the connector bucket is an arbitrary real bucket name (path-style URL)', () => {
    const real: IStoreConnector = {
      name: 'prod', store: 'content', intent: 'read',
      connector: { transport: 's3', endpoint: 'https://acc.r2.cloudflarestorage.com/', bucket: 'my-app-content' },
    };
    expect(new StoreConnectors([real]).pick('content', 'get')!.urlFor('pages/home/versions/2.json'))
      .toBe('https://acc.r2.cloudflarestorage.com/my-app-content/pages/home/versions/2.json');
    expect(parseStoreConnectors([real])).toEqual([real]);
  });

  it('a key prefix folds one bucket into per-project folders: keys go in prefixed, listings come back bare', async () => {
    const shared: IStoreConnector = {
      name: 'cdn', store: 'public-code', intent: 'read-write',
      connector: { transport: 's3', endpoint: 'https://acc.r2.cloudflarestorage.com/', bucket: 'mosetta-cdn', prefix: 'fluencypal/' },
    };
    const urls: string[] = [];
    const listing = '<?xml version="1.0"?><ListBucketResult><Contents><Key>fluencypal/modules/a.js</Key>'
      + '<Size>1</Size><ETag>&quot;e&quot;</ETag></Contents><IsTruncated>false</IsTruncated></ListBucketResult>';
    const fetchImpl = ((input: RequestInfo | URL) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(new Response(listing, { status: 200 }));
    }) as typeof fetch;
    const handle = new StoreConnectors([shared], fetchImpl).pick('public-code', 'put', 'list')!;
    expect(handle.urlFor('modules/a.js')).toBe('https://acc.r2.cloudflarestorage.com/mosetta-cdn/fluencypal/modules/a.js');
    // put stores the type and the cache policy with the object — a CDN in front serves them back
    const seen: Record<string, string>[] = [];
    const putFetch = ((_: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ ...(init?.headers as Record<string, string>) });
      return Promise.resolve(new Response(null, { status: 200 }));
    }) as typeof fetch;
    await new StoreConnectors([shared], putFetch).pick('public-code', 'put')!
      .put('modules/a.js', 'x', { contentType: 'text/javascript', cacheControl: 'public, max-age=300' });
    expect(seen[0]['content-type']).toBe('text/javascript');
    expect(seen[0]['cache-control']).toBe('public, max-age=300');
    // a condition rides along: the store answers 412 when someone else got there first
    const conditional = new StoreConnectors([shared], putFetch).pick('public-code', 'put')!;
    await conditional.put('modules.json', '[]', { ifMatch: '"abc"' });
    await conditional.put('modules/b.js', 'y', { ifNoneMatch: '*' });
    expect(seen[1]['if-match']).toBe('"abc"');
    expect(seen[1]['if-none-match']).toBeUndefined();
    expect(seen[2]['if-none-match']).toBe('*');
    const keys = await handle.list('modules/');
    expect(urls[0]).toContain(`prefix=${encodeURIComponent('fluencypal/modules/')}`);
    expect(keys.map((k) => k.key), 'store-relative keys').toEqual(['modules/a.js']);
    // the prefix is a folder: it must end with a slash, and an empty one is dropped
    expect(parseStoreConnectors([{ ...shared, connector: { ...shared.connector, prefix: 'nope' } }])).toEqual([]);
    expect(parseStoreConnectors([{ ...shared, connector: { ...shared.connector, prefix: '' } }])[0].connector)
      .toEqual({ transport: 's3', endpoint: 'https://acc.r2.cloudflarestorage.com/', bucket: 'mosetta-cdn' });
  });
});

describe('publicBaseOf: the browser-reachable public-code base', () => {
  it('web public-code wins; else the address of any readable one; else empty', () => {
    expect(publicBaseOf([s3('public-code'), web('public-code', 'http://cdn/')])).toBe('http://cdn/');
    expect(publicBaseOf([s3('public-code')])).toBe('https://s3.example.com/public-code/');
    expect(publicBaseOf([s3('content')])).toBe('');
  });
});

describe('code sources: stores of one key are one source, the first is the host', () => {
  const shop = (store: IStoreConnector['store'], url: string): IStoreConnector => ({ ...web(store, url), source: 'project/p1/shop' });
  const registry = [web('content', 'http://content/'), web('public-code', 'http://host/'), s3('private-code'), shop('public-code', 'http://shop/'), shop('private-code', 'http://shop-private/')];

  it('tileHostsOf: code stores in order, unique; a store that names none is the host', () => {
    expect(tileHostsOf(registry)).toEqual([PRIMARY_TILE_HOST, 'project/p1/shop']);
    expect(tileHostsOf([shop('public-code', 'http://shop/'), web('public-code', 'http://host/')]), 'the first is the host, whatever its key').toEqual(['project/p1/shop', PRIMARY_TILE_HOST]);
  });

  it('publicBaseOf: the host by default, a named source on request', () => {
    expect(publicBaseOf(registry)).toBe('http://host/');
    expect(publicBaseOf(registry, 'project/p1/shop')).toBe('http://shop/');
    expect(publicBaseOf(registry, 'nobody')).toBe('');
  });

  it('pickIn: one source only — another source\'s store is never taken', () => {
    const manager = new StoreConnectors(registry);
    expect(manager.pickIn('project/p1/shop', 'private-code', 'get')?.urlFor('x')).toBe('http://shop-private/x');
    expect(manager.pickIn(PRIMARY_TILE_HOST, 'private-code', 'get')?.urlFor('x')).toBe('https://s3.example.com/private-code/x');
    expect(manager.pickIn('nobody', 'private-code', 'get')).toBeNull();
  });

  it('parseStoreConnectors: a source key travels; a malformed one drops the store whole', () => {
    const parsed = parseStoreConnectors([shop('public-code', 'http://shop/'), { ...web('public-code'), source: '../escape' }, { ...web('public-code'), source: 7 }]);
    expect(parsed).toEqual([shop('public-code', 'http://shop/')]);
  });

  it('parseStoreConnectors: retains scoped npm sources and draft overlay sources while rejecting traversal', () => {
    const valid = [
      { ...web('public-code'), source: '@acme/shop' },
      { ...web('private-code'), source: '@mosetta/cabinet' },
      { ...web('public-code'), source: '@acme/shop/drafts/pr-42-v1' },
      { ...web('public-code'), source: 'my.pkg' },
      { ...web('public-code'), source: 'my.pkg/drafts/pr-42-v1' },
      { ...web('public-code'), source: 'ext/ext_0123456789abcdef' },
    ];
    const invalid = [
      { ...web('public-code'), source: '@acme' },
      { ...web('public-code'), source: '@Upper/Pkg' },
      { ...web('public-code'), source: '@acme/../evil' },
      { ...web('public-code'), source: '@acme/a/b' },
      { ...web('public-code'), source: 'a/../escape' },
      { ...web('public-code'), source: 'foo//bar' },
      { ...web('public-code'), source: 'foo/' },
      { ...web('public-code'), source: 'foo.' },
    ];
    expect(parseStoreConnectors([...valid, ...invalid])).toEqual(valid);
  });
});

describe('connectorsFromSingleOrigin: the single-origin formula (dev descriptor = runner registry)', () => {
  const manager = new StoreConnectors(connectorsFromSingleOrigin('http://127.0.0.1:3000/'));

  it('reading private-code needs only web (same URLs as the CDN form), list leads to s3', () => {
    expect(manager.pick('private-code', 'get')!.urlFor('modules.json'))
      .toBe('http://127.0.0.1:3000/private/modules.json');
    expect(manager.pick('private-code', 'list')!.provider.connector.transport).toBe('s3');
  });

  it('content is writable through the S3 entry; the client projection is public-code only', () => {
    expect(manager.pick('content', 'put')!.urlFor('config.json'))
      .toBe('http://127.0.0.1:3000/__mosetta_s3__/content/config.json');
    const client = clientProjection(connectorsFromSingleOrigin('http://x/'));
    expect(client.map((p) => p.store)).toEqual(['public-code']);
  });

  it('empty origin → empty registry (the runner honestly answers "not served")', () => {
    expect(connectorsFromSingleOrigin('')).toEqual([]);
  });
});

describe('SigV4: one implementation for signing and verification', () => {
  const creds = { accessKeyId: 'DEVR1234', secretAccessKey: 'topsecret' };
  const lookup = (id: string) => (id === creds.accessKeyId ? creds.secretAccessKey : null);
  const URL_ = 'http://127.0.0.1:3000/__mosetta_s3__/content/?prefix=pages%2Fpublished%2F';

  async function signed(method: string, url: string, body?: string, now = new Date()) {
    const headers = await signRequest({ method, url, credentials: creds, body, now });
    return new Request(url, { method, body, headers: { ...headers } });
  }

  it('roundtrip: a signed request passes verification (with query and with body)', async () => {
    expect(await verifyRequest(await signed('GET', URL_), lookup)).toEqual({ accessKeyId: creds.accessKeyId });
    const put = await signed('PUT', 'http://127.0.0.1:3000/__mosetta_s3__/content/pages/home/versions/1.json', '{"a":1}');
    expect(await verifyRequest(put, lookup)).toEqual({ accessKeyId: creds.accessKeyId });
  });

  it('a key with a literal % or a space is encoded once in the URL and signed once (S3 canonical URI)', async () => {
    // publish markers carry encodeURIComponent output in their NAME: `%2F` is part of the key
    const real: IStoreConnector = {
      name: 'prod', store: 'content', intent: 'read-write',
      connector: { transport: 's3', endpoint: 'https://acc.r2.cloudflarestorage.com/', bucket: 'b', credentials: creds },
    };
    const handle = new StoreConnectors([real]).pick('content', 'put')!;
    expect(handle.urlFor('pages/published/%2F~home~1')).toBe('https://acc.r2.cloudflarestorage.com/b/pages/published/%252F~home~1');
    expect(handle.urlFor('media/my photo.png')).toBe('https://acc.r2.cloudflarestorage.com/b/media/my%20photo.png');
    // both ends compute the canonical path from the same decoded bytes → the roundtrip holds
    const url = handle.urlFor('pages/published/%2F~home~1');
    expect(await verifyRequest(await signed('PUT', url, '{}'), lookup)).toEqual({ accessKeyId: creds.accessKeyId });
    // a URL that arrived with the parser's own encoding (a space as %20) verifies the same way
    expect(await verifyRequest(await signed('GET', 'http://x/__mosetta_s3__/content/media/my%20photo.png'), lookup))
      .toEqual({ accessKeyId: creds.accessKeyId });
  });

  it('a BYTE body signs by its own bytes — a view into a larger buffer (a node Buffer slice) included', async () => {
    const pool = new Uint8Array(64).fill(7);
    const view = pool.subarray(10, 18); // eight bytes with a byteOffset: `.slice().buffer` would be the pool
    view.set([137, 80, 78, 71, 13, 10, 26, 10]);
    const url = 'http://x/__mosetta_s3__/public-code/media/a.png';
    const headers = await signRequest({ method: 'PUT', url, credentials: creds, body: view });
    const request = new Request(url, { method: 'PUT', body: new Uint8Array(view), headers: { ...headers } });
    expect(await verifyRequest(request, lookup)).toEqual({ accessKeyId: creds.accessKeyId });
  });

  it('foreign key, tampered body and expired signature are all rejected', async () => {
    expect(await verifyRequest(await signed('GET', URL_), () => null)).toBeNull();
    const swapped = await signed('PUT', 'http://x/__mosetta_s3__/content/pages/a/versions/1.json', '{"a":1}');
    const tampered = new Request(swapped.url, { method: 'PUT', body: '{"a":2}', headers: swapped.headers });
    expect(await verifyRequest(tampered, lookup)).toBeNull();
    const old = await signed('GET', URL_, undefined, new Date(Date.now() - 16 * 60 * 1000));
    expect(await verifyRequest(old, lookup)).toBeNull();
    expect(await verifyRequest(new Request(URL_), lookup)).toBeNull(); // no signature at all
  });

  it('a handle with credentials signs itself: a ConnectorHandle request passes verification', async () => {
    let seen: Request | null = null;
    const capture = ((input: RequestInfo | URL, init?: RequestInit) => {
      seen = new Request(input, init);
      return Promise.resolve(new Response(JSON.stringify({ Contents: [] })));
    }) as typeof fetch;
    const keyed = new StoreConnectors([{
      name: 'dev', store: 'content', intent: 'read-write',
      connector: { transport: 's3', endpoint: 'http://127.0.0.1:3000/__mosetta_s3__/', bucket: 'content', credentials: creds },
    }], capture);
    await keyed.pick('content', 'list')!.list('pages/published/');
    expect(await verifyRequest(seen!, lookup)).toEqual({ accessKeyId: creds.accessKeyId });
  });
});

describe('parseStoreConnectors: the descriptor is data from the network', () => {
  it('malformed entries are dropped, valid ones pass', () => {
    const parsed = parseStoreConnectors([
      s3('content', 'read-write'),
      { name: '', store: 'content', intent: 'read', connector: { transport: 'web', url: 'x' } },
      { name: 'p', store: 'nope', intent: 'read', connector: { transport: 'web', url: 'x' } },
      { name: 'p', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: 'e' } },
      'garbage',
    ]);
    expect(parsed).toEqual([s3('content', 'read-write')]);
  });

  it('non-array → empty list', () => {
    expect(parseStoreConnectors({ providers: [] })).toEqual([]);
  });
});
