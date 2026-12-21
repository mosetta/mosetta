import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { S3Client } from '@mosetta/s3-media/http';
import { ConnectorHandle, parseListing, signRequest } from '@mosetta/stores';
import { FsMediaStore } from '../src/fsMedia';
import type { IFsMediaConfig } from '../src/fsMedia';

const credentials = { accessKeyId: 'internal', secretAccessKey: randomUUID() };
const reader = { accessKeyId: 'reader', secretAccessKey: randomUUID() };
const endpoint = 'https://storage.example/';
const bucket = 'code';
const key = 'projects/news/index.json';
const immutable = { cacheControl: 'public, max-age=31536000, immutable' };
const options = { endpoint, bucket, key, expiresSeconds: 30 };

let root: string;
let store: FsMediaStore;
let now: number;
const stores = new Set<FsMediaStore>();

function open(config: Partial<IFsMediaConfig> = {}): FsMediaStore {
  const instance = new FsMediaStore({
    root, credentials, now: () => now, readOnly: { credentials: reader, buckets: [bucket] }, ...config,
  });
  stores.add(instance);
  return instance;
}

function close(instance: FsMediaStore): void {
  instance.close();
  stores.delete(instance);
}

function transport(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return store.handle(new Request(input, init));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fs-media-'));
  now = Date.now();
  store = open();
});

afterEach(() => {
  for (const instance of stores) close(instance);
  rmSync(root, { force: true, recursive: true });
});

describe('FsMediaStore', () => {
  it('stores plain bytes at the exact bucket/key and persists metadata across restarts', async () => {
    const name = 'projects/@org/ファイル %2F π.js';
    const response = await store.put(bucket, name, 'v1', { contentType: 'text/javascript', ...immutable });
    expect(response.status).toBe(200);
    expect(readFileSync(join(root, bucket, name), 'utf8')).toBe('v1');
    close(store);
    store = open();
    const meta = await store.head(bucket, name);
    expect(meta.body).toBeNull();
    expect(meta.headers.get('content-type')).toBe('text/javascript');
    expect(meta.headers.get('cache-control')).toBe(immutable.cacheControl);
    expect(meta.headers.get('content-length')).toBe('2');
    expect(meta.headers.get('etag')).toBe(response.headers.get('etag'));
    expect(await store.cacheBytes()).toBe(0);
    expect((await store.head('private', name)).status).toBe(404);
    expect((await store.delete(bucket, name)).status).toBe(204);
    expect((await store.delete(bucket, name)).status).toBe(204);
    expect((await store.get(bucket, name)).status).toBe(404);
  });

  it('recovers pending renames and cleans abandoned uploads', async () => {
    await store.put(bucket, key, 'one');
    close(store);
    const db = new DatabaseSync(join(root, '.objects.sqlite'));
    const staged = `.part-${randomUUID()}`;
    writeFileSync(join(root, staged), 'two');
    writeFileSync(join(root, `.part-${randomUUID()}`), 'partial');
    db.prepare('UPDATE objects SET staged=?, etag=?').run(staged, '"new"');
    db.close();
    store = open();
    expect(await (await store.get(bucket, key)).text()).toBe('two');
    expect(readdirSync(root).filter(name => name.startsWith('.part-'))).toEqual([]);
  });

  it('finishes a retriable rename on the next read and refuses digest-only metadata in path mode', async () => {
    await store.put(bucket, key, 'one');
    const db = new DatabaseSync(join(root, '.objects.sqlite'));
    const staged = `.part-${randomUUID()}`;
    writeFileSync(join(root, staged), 'two');
    db.prepare('UPDATE objects SET staged=?, etag=?').run(staged, '"new"');
    db.close();
    expect(await (await store.get(bucket, key)).text()).toBe('two');
    await expect(store.put(bucket, key, 'three', { importETag: 'prior' })).rejects.toThrow();
  });

  it('serializes competing writes and keeps already opened readers pinned to the correct bytes', async () => {
    const results = await Promise.all(['one', 'two'].map(value => store.put(bucket, key, value, { ifNoneMatch: '*' })));
    expect(results.map(response => response.status)).toEqual([200, 412]);
    const old = await store.get(bucket, key);
    const etag = old.headers.get('etag')!;
    expect((await store.get(bucket, key, { ifNoneMatch: etag })).status).toBe(304);
    expect((await store.head(bucket, key, { ifMatch: '"missing"' })).status).toBe(412);
    const writes = await Promise.all(['v2', 'v3'].map(body => store.put(bucket, key, body, { ifMatch: etag })));
    expect(writes.map(response => response.status)).toEqual([200, 412]);
    expect(await old.text()).toBe('one');
    expect(await (await store.get(bucket, key)).text()).toBe('v2');
    expect((await store.put(bucket, 'absent', 'v1', { ifMatch: '*' })).status).toBe(412);
    expect((await store.put(bucket, key, '', { ifMatch: '*' })).status).toBe(200);
    expect(await (await store.get(bucket, key)).text()).toBe('');
  });

  it('serves inclusive, open-ended, suffix and unsatisfiable ranges', async () => {
    await store.put(bucket, key, 'abcdef');
    const result = await store.get(bucket, key, { range: 'bytes=1-3' });
    expect(result.status).toBe(206);
    expect(result.headers.get('content-length')).toBe('3');
    expect(result.headers.get('content-range')).toBe('bytes 1-3/6');
    expect(await result.text()).toBe('bcd');
    for (const range of ['bytes=-2', 'bytes=4-', 'bytes=4-99']) {
      expect(await (await store.get(bucket, key, { range })).text()).toBe('ef');
    }
    for (const range of ['bytes=8-9', 'bytes=3-2', 'bytes=-', 'bytes=-0', 'foo', 'bytes=1-2,3-4']) {
      expect((await store.get(bucket, key, { range })).status).toBe(416);
    }
  });

  it('rejects path traversal, dangerous aliases and links to locations outside the bucket', async () => {
    for (const bad of ['..', '../secret', 'a/../secret', '.', 'a//b', '', '/b', 'a\\b', 'a\0b']) {
      expect(() => store.get(bucket, bad)).toThrow();
    }
    expect(() => store.get('../escape', key)).toThrow();
    for (const path of ['%2fother', 'a/%5C', '%00', '%ZZ', 'a//b', 'a/%2e%2e%2fsecret']) {
      expect((await store.handle(new Request(`${endpoint}code/${path}`))).status).toBe(400);
    }
    mkdirSync(join(root, bucket));
    mkdirSync(join(root, 'outside'));
    symlinkSync(join(root, 'outside'), join(root, bucket, 'projects'));
    await expect(store.put(bucket, key, 'oops')).rejects.toThrow();
    expect(readdirSync(join(root, 'outside'))).toEqual([]);
    writeFileSync(join(root, 'secret'), 'untouched');
    symlinkSync(join(root, 'secret'), join(root, bucket, 'link'));
    await expect(store.put(bucket, 'link', 'oops')).rejects.toThrow();
    expect(readFileSync(join(root, 'secret'), 'utf8')).toBe('untouched');
  });

  it('lists the persisted modification time and refuses a replaced file link', async () => {
    await store.put(bucket, key, 'v1');
    close(store);
    const path = join(root, bucket, key);
    const modified = new Date('2026-01-02T03:04:05.000Z');
    utimesSync(path, modified, modified);
    store = open();
    expect(await (await store.get(bucket, key)).text()).toBe('v1');
    expect(await (await store.list(bucket)).text()).toContain(`<LastModified>${modified.toISOString()}</LastModified>`);

    rmSync(path);
    symlinkSync(join(root, '.objects.sqlite'), path);
    await expect(store.list(bucket)).rejects.toThrow(/Unsafe object file/);
  });

  it('lists escaped keys and distinct common prefixes with pagination', async () => {
    for (const name of ['a/1', 'a/2', 'b&>', 'c/4']) await store.put(bucket, `p/${name}`, 'abc');
    const query = new URLSearchParams({ prefix: 'p/', delimiter: '/', 'max-keys': '1' });
    const first = parseListing(await (await store.list(bucket, query)).text());
    expect(first.prefixes).toEqual(['p/a/']);
    query.set('continuation-token', first.next!);
    const second = parseListing(await (await store.list(bucket, query)).text());
    expect(second.contents[0]).toMatchObject({ key: 'p/b&>', size: 3 });
    query.set('continuation-token', second.next!);
    const third = parseListing(await (await store.list(bucket, query)).text());
    expect(third.prefixes).toEqual(['p/c/']);
    expect(third.next).toBeNull();
    expect((await store.list(bucket, new URLSearchParams('max-keys=-1'))).status).toBe(400);
  });

  it('accepts SigV4 from the regular connector and rejects tampering before publishing', async () => {
    const handle = new ConnectorHandle({
      name: 'fs', store: 'content', intent: 'read-write', connector: { transport: 's3', bucket, endpoint, credentials },
    }, transport);
    expect((await handle.put(key, 'abc', { ifNoneMatch: '*' })).status).toBe(200);
    expect(await (await handle.get(key)).text()).toBe('abc');
    expect(await handle.list('projects/')).toEqual([expect.objectContaining({ key, size: 3 })]);
    const url = endpoint + bucket + '/' + key;
    const headers = { ...await signRequest({ method: 'PUT', url, credentials, body: 'abc' }) };
    expect((await store.handle(new Request(url, { method: 'PUT', headers, body: 'bad' }))).status).toBe(400);
    expect((await store.handle(new Request(url, { method: 'PUT', headers: { ...headers, 'if-none-match': 'bad' } }))).status).toBe(400);
    expect((await store.handle(new Request(url, { method: 'PUT', headers: { ...headers, 'x-amz-copy-source': key } }))).status).toBe(400);
    expect((await store.handle(new Request(url + '?acl'))).status).toBe(400);
    expect((await store.handle(new Request(url))).status).toBe(403);
    const post = { ...await signRequest({ method: 'POST', url, credentials }) };
    expect((await store.handle(new Request(url, { method: 'POST', headers: post }))).status).toBe(405);
    expect((await handle.delete(key)).status).toBe(204);
    now += 1_000_000;
    expect((await handle.get(key)).status).toBe(403);
  });

  it('restricts the secondary credential to GET and HEAD of explicit public buckets', async () => {
    const client = new S3Client({ internalEndpoint: endpoint, credentials: reader, fetch: transport });
    await store.put(bucket, key, 'abc');
    await store.put('private', key, 'xyz');
    expect(await (await client.get(bucket, key)).text()).toBe('abc');
    expect((await client.head(bucket, key)).status).toBe(200);
    expect((await client.get('private', key)).status).toBe(403);
    expect((await client.delete(bucket, key)).status).toBe(403);
    expect((await client.put(bucket, key, Buffer.from('zzz'))).status).toBe(403);
  });

  it('binds browser URLs to method, host, key, expiry, query, content type, size and digest', async () => {
    const client = new S3Client({ internalEndpoint: endpoint, credentials });
    const headers = {
      'content-length': '3', 'content-type': 'image/png', 'if-none-match': '*',
      'x-amz-checksum-sha256': createHash('sha256').update('abc').digest('base64'),
    };
    const signed = await client.presignPut(bucket, key, { headers, expiresSeconds: 30, now: new Date(now) });
    const request = (url: string, body = 'abc', extra = {}) => new Request(url, { method: 'PUT', headers: { ...headers, ...extra }, body });
    for (const url of [signed.replace('news', 'other'), signed.replace('storage.', 'other.'), signed + '&a=b', signed + '&X-Amz-Expires=300']) {
      expect((await store.handlePresigned(request(url))).status).toBe(403);
    }
    expect((await store.handlePresigned(request(signed, 'abc', { 'content-type': 'text/html' }))).status).toBe(403);
    expect((await store.handlePresigned(request(signed, 'bad'))).status).toBe(400);
    expect((await store.handlePresigned(request(signed, 'a'))).status).toBe(400);
    expect((await store.handlePresigned(request(signed))).status).toBe(200);
    expect((await store.handlePresigned(request(signed))).status).toBe(412);
    expect((await store.handlePresigned(new Request(signed))).status).toBe(403);
    const get = await store.presign({ ...options, method: 'GET' });
    expect(await (await store.handlePresigned(new Request(get))).text()).toBe('abc');
    const put = await store.presign({ ...options, key: 'a %2Fb', method: 'PUT' });
    expect((await store.handlePresigned(new Request(put, { method: 'PUT', body: 'abc' }))).status).toBe(200);
    expect((await store.handlePresigned(new Request(endpoint + bucket + '/' + key))).status).toBe(403);
    now += 31_000;
    expect((await store.handlePresigned(new Request(get))).status).toBe(403);
    expect((await store.handlePresigned(request(signed))).status).toBe(403);
  });

  it('leaves neither a partial object nor a temporary file after an interrupted stream', async () => {
    await expect(store.put(bucket, key, 'abc', { signal: AbortSignal.abort() })).rejects.toThrow();
    await expect(store.put(bucket, key, 'abc', { contentLength: 2 })).rejects.toThrow();
    expect((await store.head(bucket, key)).status).toBe(404);
    expect(readdirSync(root).filter(file => file.startsWith('.part-'))).toHaveLength(0);
  });
});

describe('S3 write-through', () => {
  const s3 = { internalEndpoint: endpoint, credentials, fetch: transport };
  const limit = 6 / (1024 * 1024);
  function cache(config: Partial<IFsMediaConfig> = {}): FsMediaStore {
    return open({ s3, root: join(root, '.cache'), cacheMaxMb: limit, ...config });
  }

  it('persists upstream first, preserves immutable reads on disk and evicts least recently used bytes', async () => {
    const layer = cache();
    await layer.put(bucket, 'a', 'aaa', immutable);
    await layer.put(bucket, 'b', 'bbb', immutable);
    expect(await layer.cacheBytes()).toBe(6);
    expect(await (await layer.get(bucket, 'a')).text()).toBe('aaa');
    await layer.put(bucket, 'c', 'ccc', immutable);
    expect(existsSync(join(root, '.cache', bucket, 'a'))).toBe(true);
    expect(existsSync(join(root, '.cache', bucket, 'b'))).toBe(false);
    expect(readFileSync(join(root, bucket, 'b'), 'utf8')).toBe('bbb');
    expect(await (await layer.get(bucket, 'b')).text()).toBe('bbb');
    expect(existsSync(join(root, '.cache', bucket, 'a'))).toBe(false);
    expect(await layer.cacheBytes()).toBe(6);
    close(layer);
    const restarted = cache({ cacheMaxMb: limit / 2 });
    expect(await restarted.cacheBytes()).toBe(3);
    const signal = new AbortController().signal;
    expect((await restarted.put(bucket, 'large', 'oversize', { signal })).status).toBe(200);
    expect(await (await restarted.get(bucket, 'large')).text()).toBe('oversize');
    expect(await restarted.cacheBytes()).toBe(3);
    const listed = await restarted.list(bucket);
    expect(parseListing(await listed.text()).contents.map(row => row.key)).toEqual(['a', 'b', 'c', 'large']);
    expect((await restarted.delete(bucket, 'b', signal)).status).toBe(204);
    expect((await store.head(bucket, 'b')).status).toBe(404);
  });

  it('preserves ETags, revalidates mutable entries and honours upstream conditions', async () => {
    const layer = cache();
    const etag = (await layer.put(bucket, key, 'aaa')).headers.get('etag')!;
    expect((await layer.put(bucket, key, 'bad', { ifMatch: '"wrong"' })).status).toBe(412);
    expect((await layer.head(bucket, key)).headers.get('etag')).toBe(etag);
    expect(await (await layer.get(bucket, key)).text()).toBe('aaa');
    const next = await store.put(bucket, key, 'bbb', { ifMatch: etag });
    expect(await (await layer.get(bucket, key)).text()).toBe('bbb');
    expect((await layer.get(bucket, key, { ifNoneMatch: next.headers.get('etag')! })).status).toBe(304);
    await store.delete(bucket, key);
    expect((await layer.get(bucket, key)).status).toBe(404);
    expect(await layer.cacheBytes()).toBe(0);
    expect((await layer.get(bucket, key)).status).toBe(404);
    await store.put(bucket, key, 'aaa');
    expect((await layer.get(bucket, key, { ifNoneMatch: etag })).status).toBe(304);
    expect(await (await layer.get(bucket, key, { range: 'bytes=0-1' })).text()).toBe('aa');
  });

  it('never acknowledges a failed upstream write or turns a local-only store into a disposable cache', async () => {
    expect(() => open({ s3 })).toThrow();
    expect(() => open({ readOnly: { credentials, buckets: [bucket] } })).toThrow();
    expect(() => cache({ cacheMaxMb: -1 })).toThrow();
    const layer = cache({ s3: { ...s3, fetch: async (_input, init) => {
      await new Response(init?.body).arrayBuffer();
      return new Response(null, { status: 503 });
    } } });
    expect((await layer.put(bucket, key, 'abc')).status).toBe(503);
    expect(await layer.cacheBytes()).toBe(0);
    expect(existsSync(join(root, '.cache', bucket, key))).toBe(false);
  });

  it('starts on an empty disk, reads from S3 and allows disabling the cache', async () => {
    await store.put(bucket, key, 'abc', immutable);
    const layer = cache();
    expect(await (await layer.get(bucket, key)).text()).toBe('abc');
    expect(await layer.cacheBytes()).toBe(3);
    rmSync(join(root, '.cache', bucket, key));
    expect(await (await layer.get(bucket, key)).text()).toBe('abc');
    close(layer);
    const disabled = cache({ cacheMaxMb: 0 });
    expect(await disabled.cacheBytes()).toBe(0);
    expect(await (await disabled.get(bucket, key)).text()).toBe('abc');
    expect(await disabled.cacheBytes()).toBe(0);
  });
});
