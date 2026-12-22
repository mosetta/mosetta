import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeSqliteDatabase, NodeSqliteStatement } from '@mosetta/sqlite-http/node';
import { signRequest } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { VpsPermissionIndexes } from '../src/vpsPermissionIndexes';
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

describe('grouped primary permission index validation', () => {
  const cfg = resolveVpsConfig({
    S3_INTERNAL_ENDPOINT: 'http://garage:3900', S3_MUTABLE_OBJECTS_SQL: '1',
    S3_ACCESS_KEY_ID: credentials.accessKeyId, S3_SECRET_ACCESS_KEY: credentials.secretAccessKey,
  });
  const source: IStoreConnector = {
    name: 'own', intent: 'read', store: 'public-code',
    connector: { transport: 'web', url: cfg.codeOrigin + '/projects/site-a/' },
  };
  const privateSource = (secret = credentials.secretAccessKey): IStoreConnector => ({
    name: 'private', intent: 'read', store: 'private-code', connector: {
      transport: 's3', endpoint: cfg.s3ProviderEndpoint + '/', bucket: cfg.codePrivateBucket,
      prefix: 'projects/site-a/', credentials: { ...credentials, secretAccessKey: secret },
    },
  });
  const body = { version: 1, palettes: {} };

  it('checks both validators in one primary read and re-enters the store on change, deletion and credential rotation', async () => {
    const f = await fixture();
    const stores = [source, privateSource()];
    const get = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body, { headers: { ETag: '"v1"' } })));
    const reader = new VpsPermissionIndexes(cfg, f.indexDatabase, get);
    f.seed(cfg.codeBucket, '{}', '"v1"');
    f.seed(cfg.codePrivateBucket, '{}', '"v1"');
    const expected = await reader.snapshot(stores, [], true);
    expect(get).toHaveBeenCalledTimes(2);
    const notify = vi.fn();
    expect((await reader.snapshot(stores, [], true, notify)).entries).toEqual(expected.entries);
    expect(f.select).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls).toEqual([[304, true], [304, true]]);
    get.mockImplementation(() => Promise.resolve(new Response(null, { status: 403 })));
    await expect(reader.snapshot([source, privateSource('rotated')], [], true)).rejects.toMatchObject({ name: 'ProjectPermissionsUnavailable' });
    f.seed(cfg.codePrivateBucket, '{}', '"v2"');
    await expect(reader.snapshot(stores, [], true)).rejects.toMatchObject({ name: 'ProjectPermissionsUnavailable' });
    f.seed(cfg.codePrivateBucket, null, null);
    await expect(reader.snapshot(stores, [], true)).rejects.toMatchObject({ name: 'ProjectPermissionsUnavailable' });
  });

  it('keeps probing a missing private index when the public one matches', async () => {
    const f = await fixture();
    f.seed(cfg.codeBucket, '{}', '"v1"');
    const get = vi.fn<typeof fetch>((input) => {
      const url = input instanceof Request ? input.url : input.toString();
      return Promise.resolve(url.startsWith(cfg.codeOrigin + '/')
        ? Response.json(body, { headers: { ETag: '"v1"' } })
        : new Response(null, { status: 404 }));
    });
    const reader = new VpsPermissionIndexes(cfg, f.indexDatabase, get);
    const sources = [source, privateSource()];
    await reader.snapshot(sources, [], true);
    const notify = vi.fn();
    await reader.snapshot(sources, [], true, notify);
    expect(get).toHaveBeenCalledTimes(3);
    expect(notify.mock.calls).toContainEqual([304, true]);
    expect(notify.mock.calls).toContainEqual([404]);
  });

  it('uses the exact parsed index that matched even when another refresh wins during validation', async () => {
    const entered = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    let validating = false;
    class RacingReader extends VpsPermissionIndexes {
      protected override async validateIndexes(): Promise<boolean> {
        if (validating) return false;
        validating = true;
        entered.resolve();
        await resumed.promise;
        return true;
      }
    }
    const changed = { version: 1, palettes: { '@site/demo': { latest: '1.0.0', versions: ['1.0.0'] } } };
    const get = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 404 })));
    get.mockResolvedValueOnce(Response.json(body, { headers: { ETag: '"v1"' } }));
    get.mockResolvedValueOnce(Response.json(changed, { headers: { ETag: '"v2"' } }));
    const reader = new RacingReader(cfg, () => undefined, get);
    const pending = await reader.snapshot([source], [], true);
    const first = reader.snapshot([source], [], true);
    await entered.promise;
    await reader.snapshot([source], [], true);
    expect(get).toHaveBeenCalledTimes(3);
    resumed.resolve();
    expect((await first).entries).toEqual(pending.entries);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('never validates an external source, unavailable primary, or missing lease against local data', async () => {
    const f = await fixture();
    const get = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body, { headers: { ETag: '"v1"' } })));
    const reader = new VpsPermissionIndexes(cfg, f.indexDatabase, get);
    f.seed(cfg.codeBucket, '{}', '"v1"');
    const external = [{ ...source, connector: { transport: 'web' as const, url: 'https://external.test/projects/site-a/' } }];
    await reader.snapshot(external, [], true);
    await reader.snapshot(external, [], true);
    await reader.snapshot([source], [], true);
    f.indexDatabase.mockReturnValueOnce(undefined);
    await reader.snapshot([source], [], true);
    expect(get).toHaveBeenCalledTimes(4);
    expect(f.select).not.toHaveBeenCalled();
    f.select.mockImplementationOnce(() => {
      throw new Error('no database');
    });
    await expect(reader.snapshot([source], [], true)).rejects.toMatchObject({ name: 'ProjectPermissionsUnavailable' });
    expect(get).toHaveBeenCalledTimes(4);
  });
});
