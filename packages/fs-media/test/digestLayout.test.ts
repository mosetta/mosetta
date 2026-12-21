import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseListing, signRequest } from '@mosetta/stores';
import { FsMediaStore } from '../src/fsMedia';

const credentials = { accessKeyId: 'owner', secretAccessKey: randomUUID() };
const reader = { accessKeyId: 'reader', secretAccessKey: randomUUID() };
const endpoint = 'https://storage.invalid/';
const config = { credentials, layout: 'digest' as const, readOnly: { credentials: reader, buckets: ['code'] } };
let store: FsMediaStore;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fs-digest-'));
  store = new FsMediaStore({ ...config, root });
});

afterEach(() => {
  store.close();
  rmSync(root, { force: true, recursive: true });
});

describe('Digest layout', () => {
  it('keeps object and prefix distinct, even with long, nested, case-sensitive S3 keys', async () => {
    const keys = ['dir', 'dir/name', 'DIR', 'dir/' + 'a'.repeat(512), 'π/ß/💡/%2f'];
    for (const key of keys) await store.put('projects', key, key);
    await store.put('private', 'dir', 'secret');
    store.close();
    store = new FsMediaStore({ ...config, root });
    for (const key of keys) expect(await (await store.get('projects', key)).text()).toBe(key);
    const page = parseListing(await (await store.list('projects')).text());
    expect(page.contents.map(row => row.key).sort()).toEqual([...keys].sort());
    await store.delete('projects', 'dir');
    expect((await store.get('projects', 'dir')).status).toBe(404);
    expect(await (await store.get('projects', 'dir/name')).text()).toBe('dir/name');
    expect(await (await store.get('private', 'dir')).text()).toBe('secret');
  });

  it('retains previous CAS tokens, modification dates and a whitelist of representation headers', async () => {
    const modified = new Date('2026-03-04T05:06:07Z');
    const original = {
      importETag: 'etag-old', importLastModified: modified.toISOString(), contentType: 'image/png',
      cacheControl: 'max-age=123', contentLength: 3, metadata: {
        'X-Amz-Meta-Source': 'v1', 'content-disposition': 'attachment', 'content-language': 'en',
        expires: 'Wed, 11 Mar 2026 05:06:07 GMT', 'set-cookie': 'no', etag: '"no"', 'content-length': '100',
      },
    };
    expect((await store.put('code', 'one', 'abc', original)).headers.get('etag')).toBe('"etag-old"');
    await store.put('code', 'two', 'def', { ...original, importETag: '"quoted"', importLastModified: modified.getTime() });
    store.close();
    store = new FsMediaStore({ ...config, root });
    const head = await store.head('code', 'one');
    expect(head.headers.get('content-length')).toBe('3');
    expect(head.headers.get('content-disposition')).toBe('attachment');
    expect(head.headers.get('content-language')).toBe('en');
    expect(head.headers.get('content-type')).toBe('image/png');
    expect(head.headers.get('cache-control')).toBe('max-age=123');
    expect(head.headers.get('last-modified')).toBe(modified.toUTCString());
    expect(head.headers.get('x-amz-meta-source')).toBe('v1');
    expect(head.headers.get('expires')).toBe(original.metadata.expires);
    expect(head.headers.has('set-cookie')).toBe(false);
    expect((await store.head('code', 'two')).headers.get('etag')).toBe('"quoted"');
    expect(await (await store.list('code')).text()).toContain(modified.toISOString());
    expect((await store.put('code', 'one', 'new', { ifMatch: '"wrong"' })).status).toBe(412);
    expect((await store.put('code', 'one', 'new', { ifMatch: '"etag-old"' })).status).toBe(200);
    expect((await store.head('code', 'one')).headers.has('x-amz-meta-source')).toBe(false);
  });

  it('refuses another writer or a different layout, detects missing bytes and rejects invalid imports', async () => {
    expect(() => new FsMediaStore({ ...config, root })).toThrow();
    expect(() => new FsMediaStore({ ...config, root, s3: { internalEndpoint: endpoint, credentials } })).toThrow();
    await expect(store.put('code', 'key', '', { importLastModified: 'bad' })).rejects.toThrow();
    await expect(store.put('code', 'key', '', { importETag: '"broken' })).rejects.toThrow();
    await store.put('code', 'key', 'abc');
    const id = createHash('sha256').update('key').digest('hex');
    unlinkSync(join(root, 'code', id.slice(0, 2), id));
    await expect(store.head('code', 'key')).rejects.toThrow();
    store.close();
    expect(() => new FsMediaStore({ credentials, root })).toThrow();
    store = new FsMediaStore({ ...config, root });
  });

  it('completes interrupted deletes and renames before exposing the volume again', async () => {
    await store.put('code', 'old', 'abc');
    await store.put('code', 'new', 'def');
    store.close();
    const db = new DatabaseSync(join(root, '.objects.sqlite'));
    const staged = `.part-${randomUUID()}`;
    writeFileSync(join(root, staged), 'ghi');
    db.prepare('UPDATE objects SET staged=? WHERE key=?').run('delete', 'old');
    db.prepare('UPDATE objects SET staged=? WHERE key=?').run(staged, 'new');
    db.close();
    store = new FsMediaStore({ ...config, root });
    expect((await store.head('code', 'old')).status).toBe(404);
    expect(await (await store.get('code', 'new')).text()).toBe('ghi');
    expect(parseListing(await (await store.list('code')).text()).contents.map(entry => entry.key)).toEqual(['new']);
  });

  it('checks presigned metadata before the first byte is committed', async () => {
    const headers = { 'x-amz-meta-key': 'ok' };
    const url = await store.presign({ bucket: 'projects', key: 'ticket', method: 'PUT', endpoint, headers, expiresSeconds: 30 });
    const tampered = new Request(url, { method: 'PUT', headers: { ...headers, 'content-encoding': 'gzip' }, body: 'x' });
    expect((await store.handlePresigned(tampered)).status).toBe(403);
    expect((await store.handlePresigned(new Request(url, { method: 'PUT', headers, body: 'x' }))).status).toBe(200);
    expect((await store.head('projects', 'ticket')).headers.get('x-amz-meta-key')).toBe('ok');
  });

  it('honors Content-MD5 and SHA-256 on signed writes and refuses a list with the secondary identity', async () => {
    const url = endpoint + 'code/file';
    const body = 'abc';
    const auth = await signRequest({ method: 'PUT', url, credentials, body });
    function request(md5: string, value = body): Request {
      const headers = { ...auth, 'content-md5': md5, 'x-amz-meta-check': 'ok' };
      return new Request(url, { method: 'PUT', headers, body: value });
    }
    function checksum(value: string): string {
      return createHash('md5').update(value).digest('base64');
    }
    expect((await store.handle(request(checksum('bad')))).status).toBe(400);
    expect((await store.handle(request(checksum('bad'), 'bad'))).status).toBe(400);
    expect((await store.get('code', 'file')).status).toBe(404);
    expect((await store.handle(request(checksum(body)))).status).toBe(200);
    expect((await store.head('code', 'file')).headers.get('x-amz-meta-check')).toBe('ok');
    for (const [path, method, status] of [['code', 'HEAD', 200], ['code/', 'HEAD', 200], ['private', 'HEAD', 403], ['code/?list-type=2', 'GET', 403]] as const) {
      const headers = { ...await signRequest({ method, url: endpoint + path, credentials: reader }) };
      expect((await store.handle(new Request(endpoint + path, { method, headers }))).status).toBe(status);
    }
  });
});
