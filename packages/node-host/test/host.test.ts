import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createMosettaLoader, createPublicFetch } from '../src/index.mjs';
import { installExecutor, installedExecutor } from '../src/native.mjs';

const request = () => new Request('https://public.example/');
const resolve = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
const response = (body: Readable, statusCode = 200, headers = {}) => Object.assign(body, { statusCode, headers });
afterEach(() => vi.unstubAllEnvs());

it('selects only a verified, complete build and refuses partial overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mosetta-install-'));
  const dir = join(root, 'cache');
  try {
    expect(() => installedExecutor({}, dir)).toThrow('mosetta-install-workerd');
    const digest = createHash('sha256').update('fixture').digest('hex');
    await writeFile(join(root, 'workerd'), 'fixture');
    await writeFile(join(root, 'workerd.guard'), 'fixture');
    await expect(installExecutor(root, 'bad', digest, dir)).rejects.toThrow('Usage');
    await expect(installExecutor(root, 'a'.repeat(64), digest, dir)).rejects.toThrow('checksum');
    await installExecutor(root, digest, digest, dir);
    await installExecutor(root, digest, digest, dir);
    const binary = join(dir, digest, 'workerd');
    expect(installedExecutor({}, dir)).toEqual({ binary, sha256: digest });
    expect(() => installedExecutor({ MOSETTA_WORKERD_BINARY: binary }, dir)).toThrow('together');
    vi.stubEnv('MOSETTA_WORKERD_BINARY', binary);
    vi.stubEnv('MOSETTA_WORKERD_SHA256', digest.toUpperCase());
    const pool = createMosettaLoader();
    expect(pool.siteOf('prj:example:hash')).toBe('example');
    expect(pool.bindingMethods('STORE_1')).toContain('get');
    expect(pool.bindingMethods('DATABASE')).toContain('query');
    expect(pool.bindingMethods('UNKNOWN')).toBeNull();
    await expect(pool.ready()).rejects.toThrow('pinned workerd');
    await pool.dispose();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it('holds slots through streaming and releases them on cancel, failure and EOF', async () => {
  const stream = new PassThrough();
  const transport = vi.fn()
    .mockResolvedValueOnce(response(stream))
    .mockRejectedValueOnce(Error('private detail'))
    .mockResolvedValueOnce(response(Readable.from([Buffer.from('ok')])))
    .mockResolvedValueOnce(response(Readable.from([]), 204));
  const send = createPublicFetch({ transport, resolve, maxActive: 1 });
  const first = await send(request());
  expect((await send(request())).status).toBe(429);
  await first.body.cancel();
  await new Promise(resolve => setImmediate(resolve));
  await expect(send(request())).rejects.toMatchObject({ name: 'NetworkError' });
  expect(await (await send(request())).text()).toBe('ok');
  expect((await send(request())).body).toBeNull();
  expect(() => createPublicFetch({ timeoutMs: 0 })).toThrow(RangeError);
});

it('checks all DNS results and each redirect and strips service headers', async () => {
  const transport = vi.fn()
    .mockResolvedValueOnce(response(Readable.from([]), 302, { location: 'https://other.example/' }))
    .mockResolvedValueOnce(response(Readable.from([]), 200, { 'x-mosetta-private': 'test', 'set-cookie': ['a=1', 'b=2'] }))
    .mockResolvedValueOnce(response(Readable.from([]), 307, { location: 'http://127.0.0.1/' }));
  const send = createPublicFetch({ transport, resolve });
  const answer = await send(new Request(request(), {
    method: 'POST', body: 'test',
    headers: { authorization: 'a', cookie: 'b', 'x-mosetta-key': 's', connection: 'private', private: 'c' },
  }));
  expect(answer.url).toBe('https://other.example/');
  expect(answer.redirected).toBe(true);
  expect(answer.headers.has('x-mosetta-private')).toBe(false);
  expect(answer.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  await answer.text();
  expect(transport.mock.calls[1][1].headers).toEqual({ 'accept-encoding': 'identity' });
  expect(transport.mock.calls[1][1].method).toBe('GET');
  await expect(send(request())).rejects.toThrow('Public fetch unavailable');
  const mixed = createPublicFetch({ transport, resolve: async () => [...await resolve(), { address: '::1', family: 6 }] });
  await expect(mixed(request())).rejects.toThrow('Public fetch unavailable');
  expect(transport).toHaveBeenCalledTimes(3);
});
