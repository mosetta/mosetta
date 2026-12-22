import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeSqliteDatabase, NodeSqliteStatement } from '@mosetta/sqlite-http/node';
import { signRequest } from '@mosetta/stores';
import { resolveVpsConfig } from '../src/vpsEnvConfig';
import { VpsMutableObjects } from '../src/vpsMutableObjects';

const credentials = { accessKeyId: 'publisher', secretAccessKey: 'test' };
const config = resolveVpsConfig({
  S3_INTERNAL_ENDPOINT: 'http://garage:3900',
  S3_ACCESS_KEY_ID: credentials.accessKeyId,
  S3_SECRET_ACCESS_KEY: credentials.secretAccessKey,
});
const key = 'projects/site-a/index.json';
const databases: NodeSqliteDatabase[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

async function fixture() {
  const root = new NodeSqliteDatabase();
  databases.push(root);
  const scoped = new NodeSqliteDatabase(root.raw);
  const select = vi.spyOn(scoped, 'prepare');
  const indexDatabase = vi.fn<() => NodeSqliteDatabase | undefined>(() => scoped);
  const legacy = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })));
  const storage = new VpsMutableObjects(config, root, { fetch: legacy, now: Date.now, indexDatabase });
  await storage.ready();
  const primary = vi.spyOn(root, 'prepare');
  const first = vi.spyOn(NodeSqliteStatement.prototype, 'first');
  const seed = (bucket: string, bytes: string | null, etag: string | null, path = key) => {
    root.raw.prepare('INSERT OR REPLACE INTO vps_mutable_objects VALUES (?,?,?,?,?,?)')
      .run(bucket, path, bytes === null ? null : new TextEncoder().encode(bytes), etag, 'application/json', 'no-cache');
  };
  const signed = async (bucket: string, headers: Record<string, string>, method = 'GET', path = key) => {
    const url = config.s3ProviderEndpoint + '/' + bucket + '/' + path;
    const signature = await signRequest({ method, url, credentials });
    return storage.tryFetch(new Request(url, { method, headers: { ...signature, ...headers } }));
  };
  const web = (headers: Record<string, string>, method = 'GET', path = key) => storage.publicIndex(
    path, new Request('https://code.test/' + path, { method, headers }), legacy,
  );
  return { root, storage, select, indexDatabase, primary, first, seed, web, signed, legacy };
}

describe('VPS code index revalidation', () => {
  it.each(['web', 'private'])('omits the %s payload from SQL without losing status or headers', async (side) => {
    const f = await fixture();
    const bucket = side === 'web' ? config.codeBucket : config.codePrivateBucket;
    const get = (headers: Record<string, string>) => side === 'web' ? f.web(headers) : f.signed(bucket, headers);
    f.seed(bucket, 'x'.repeat(256 * 1024), '"v1"');
    for (const tag of ['"v1"', 'W/"v1"', '"stale", W/"v1"', '*']) {
      const response = await get({ 'if-none-match': tag });
      expect(response?.status).toBe(304);
      expect(response?.body).toBeNull();
      expect(Object.fromEntries(response!.headers)).toEqual({
        etag: '"v1"', 'content-type': 'application/json', 'cache-control': 'no-cache',
      });
      expect(await f.first.mock.results.at(-1)?.value).toMatchObject({ body: null, present: 1 });
    }
    const denied = await get({ 'if-none-match': '"v1"', 'if-match': '"wrong"' });
    expect(denied?.status).toBe(412);
    expect(denied?.headers.get('etag')).toBe('"v1"');
    f.seed(bucket, 'update', '"v2"');
    const changed = await get({ 'if-none-match': '"v1"' });
    expect(changed?.status).toBe(200);
    expect(changed?.headers.get('etag')).toBe('"v2"');
    expect(changed?.headers.get('content-length')).toBe('6');
    expect(await changed?.text()).toBe('update');
    expect(await (await get({}))?.text()).toBe('update');
    f.seed(bucket, null, null);
    expect((await get({ 'if-none-match': '*' }))?.status).toBe(404);
    expect(f.select).toHaveBeenCalledTimes(8);
    expect(f.primary).not.toHaveBeenCalled();
    expect(f.legacy).not.toHaveBeenCalled();
  });

  it('never borrows the connection for unsigned private requests, HEAD, signed public reads or unrelated keys', async () => {
    const f = await fixture();
    const url = config.s3ProviderEndpoint + '/' + config.codePrivateBucket + '/' + key;
    expect((await f.storage.tryFetch(new Request(url)))?.status).toBe(403);
    expect(f.primary).not.toHaveBeenCalled();
    for (const path of ['projects/site-a/deps/index.json', 'projects/site-a/drafts/pool.json']) {
      f.seed(config.codeBucket, 'public', '"v1"', path);
      f.seed(config.codePrivateBucket, 'private', '"v1"', path);
      expect(await (await f.web({}, 'GET', path))?.text()).toBe('public');
      expect(await (await f.signed(config.codePrivateBucket, {}, 'GET', path))?.text()).toBe('private');
    }
    f.seed(config.codeBucket, 'public', '"v1"');
    f.seed(config.codePrivateBucket, 'private', '"v1"');
    expect((await f.web({}, 'HEAD'))?.headers.get('content-length')).toBe('6');
    expect((await f.signed(config.codePrivateBucket, {}, 'HEAD'))?.headers.get('content-length')).toBe('7');
    expect(await (await f.signed(config.codeBucket, {}))?.text()).toBe('public');
    expect(f.indexDatabase).not.toHaveBeenCalled();
    expect(f.primary).toHaveBeenCalledTimes(7);
  });

  it('imports a legacy index on the original connection and preserves a missing key', async () => {
    const f = await fixture();
    expect((await f.web({ 'if-none-match': '*' }))?.status).toBe(404);
    expect(f.root.raw.prepare('SELECT count(*) AS n FROM vps_mutable_objects').get()?.n).toBe(0);
    f.legacy.mockResolvedValueOnce(new Response('old', { headers: { etag: '"v1"' } }));
    expect((await f.web({ 'if-none-match': '"v1"' }))?.status).toBe(304);
    expect(f.select).toHaveBeenCalledTimes(2);
    expect(f.primary.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(true);
    expect(await (await f.web({}))?.text()).toBe('old');
    expect(f.legacy).toHaveBeenCalledTimes(2);
  });

  it('never substitutes empty bytes if the HTTP validator changes during the lookup', async () => {
    const f = await fixture();
    f.seed(config.codeBucket, 'current', '"v1"');
    const request = new Request('https://code.test/' + key, { headers: { 'if-none-match': '"v1"' } });
    f.select.mockImplementationOnce((sql) => {
      request.headers.delete('if-none-match');
      return f.root.prepare(sql);
    });
    const response = await f.storage.publicIndex(key, request, f.legacy);
    expect(await f.first.mock.results[0].value).toMatchObject({ body: null, present: 1 });
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe('current');
    expect(f.legacy).not.toHaveBeenCalled();
  });

  it('uses the primary when no session is bound and fails closed on a SQL error', async () => {
    const f = await fixture();
    f.seed(config.codeBucket, 'current', '"v1"');
    f.indexDatabase.mockReturnValueOnce(undefined);
    expect((await f.web({ 'if-none-match': '"v1"' }))?.status).toBe(304);
    expect(await f.first.mock.results[0].value).toMatchObject({ body: null, present: 1 });
    f.select.mockImplementation(() => {
      throw new Error('closed connection');
    });
    expect((await f.web({}))?.status).toBe(503);
    expect((await f.signed(config.codePrivateBucket, {}))?.status).toBe(503);
    expect(f.primary).toHaveBeenCalledTimes(1);
    expect(f.legacy).not.toHaveBeenCalled();
  });
});
