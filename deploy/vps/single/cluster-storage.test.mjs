import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { legacyGaragePublicReader } from '../../../packages/vps/src/garagePublicReader.mjs';

const directory = fileURLToPath(new URL('.', import.meta.url));
const options = { host: '127.0.0.1', apiPort: 0, webPort: 0 };
const env = {
  S3_BUCKET_PROJECTS: 'projects', S3_BUCKET_CODE: 'code', S3_BUCKET_CODE_PRIVATE: 'private', S3_BUCKET_CDN: 'cdn',
  PLATFORM_DOMAIN: 'test.invalid', PLATFORM_INTERNAL_SECRET: randomUUID(), S3_MUTABLE_OBJECTS_SQL: '1',
  S3_ACCESS_KEY_ID: 'owner', S3_SECRET_ACCESS_KEY: randomUUID(),
};
const credentials = { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY };
const digest = value => createHash('sha256').update(value).digest('hex');
let startClusterStorage, openClusterStore, S3SigV4Signer, storage, temp;

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'cluster-storage-'));
  env.MOSETTA_STORAGE_ROOT = join(temp, 'storage');
  const { build } = createRequire(new URL('../../../packages/vps/package.json', import.meta.url))('esbuild');
  const outfile = join(temp, 'server.mjs');
  await build({
    bundle: true, platform: 'node', format: 'esm', outfile,
    stdin: {
      resolveDir: directory,
      contents: "export * from './cluster-storage.mjs'; export { S3SigV4Signer } from '../../../packages/s3-media/src/s3Http.ts';",
    },
  });
  ({ startClusterStorage, openClusterStore, S3SigV4Signer } = await import(pathToFileURL(outfile).href));
  const importer = await openClusterStore(env);
  try {
    await importer.put('code', 'one @org/π.js', 'export {}', { importETag: 'prior', contentType: 'text/javascript' });
    await importer.put('code', 'projects/app/index.json', 'stale');
    await importer.put('cdn', 'image.jpg', 'image');
    await importer.put('private', 'secret', 'secret');
  } finally { importer.close(); }
  storage = await startClusterStorage(env, options);
});

after(async () => {
  if (storage) await storage.close();
  if (temp) await rm(temp, { recursive: true, force: true });
});

function send(port, host, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { ...headers, host } }, res => {
      const parts = [];
      res.on('data', chunk => parts.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function signed(host, path, { method = 'GET', body, account = credentials, headers } = {}) {
  const auth = await S3SigV4Signer.signRequest({
    method, url: 'http://' + host + path, credentials: account, payloadHash: body && digest(body),
  });
  return send(storage.apiPort, host, path, { method, body, headers: { ...auth, ...headers } });
}

test('migration and live host share CAS tokens, ranges and permissions across both internal origins', async () => {
  const key = '/code/one%20%40org/%CF%80.js';
  const account = await legacyGaragePublicReader(env.PLATFORM_INTERNAL_SECRET);
  for (const host of ['garage:3900', 'edge-runtime:3900']) {
    assert.equal((await signed(host, '/code', { method: 'HEAD', account })).status, 200);
    assert.equal((await signed(host, '/private', { method: 'HEAD', account })).status, 403);
    assert.equal((await signed(host, '/private/secret', { account })).status, 403);
    assert.equal((await signed(host, '/private/secret')).body, 'secret');
    assert.equal((await signed(host, '/other/file')).status, 403);
    assert.equal((await signed(host, key, { account, method: 'DELETE' })).status, 403);
    assert.equal((await signed(host, key, { account })).body, 'export {}');
    assert.equal((await signed(host, key, { headers: { 'if-none-match': '"prior"' } })).status, 304);
    assert.equal((await signed(host, '/code/?list-type=2', { account })).status, 403);
    assert.match((await signed(host, '/code/?list-type=2')).body, /one @org\/π.js/);
  }
  const opts = { body: 'hello', method: 'PUT', headers: { 'if-none-match': '*' } };
  const writes = await Promise.all(['garage:3900', 'edge-runtime:3900'].map(host => signed(host, '/projects/key', opts)));
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 412]);
  assert.equal((await signed('garage:3900', '/projects/key', { method: 'DELETE' })).status, 204);
});

test('public code and CDN never expose private buckets, SQL shadows, listings, aliases or writes', async () => {
  const web = (host, path, opts) => send(storage.webPort, host, path, opts);
  const host = 'code.web.garage.internal';
  const key = '/one%20%40org/%CF%80.js?v=3';
  const res = await web(host, key, { headers: { range: 'bytes=0-5' } });
  assert.equal(res.status, 206);
  assert.equal(res.body, 'export');
  assert.equal(res.headers['content-type'], 'text/javascript');
  assert.equal(res.headers.etag, '"prior"');
  assert.equal((await web('code.test.invalid', key, { method: 'HEAD' })).headers['content-length'], '9');
  assert.equal((await web('cdn.web.garage.internal', '/image.jpg')).body, 'image');
  assert.equal((await web(host, '/projects/app/index.json')).status, 404);
  assert.equal((await web('private.web.garage.internal', '/secret')).status, 403);
  assert.equal((await web(host, key, { method: 'PUT', body: 'change' })).status, 403);
  assert.equal((await web(host, '/?list-type=2')).status, 404);
  for (const path of ['//secret', '/a/../secret', '/a/%2E%2e/secret', '/a%2fb', '/a%5Cb', '/%ZZ', '/%00']) {
    assert.equal((await web(host, path)).status, 400);
  }
});

test('presigned public media PUT validates target, payload and signed headers, even through the HTTP adapter', async () => {
  const host = 's3.test.invalid';
  const body = 'abc';
  const headers = {
    'content-length': '3', 'content-type': 'image/png', 'if-none-match': '*',
    'x-amz-checksum-sha256': createHash('sha256').update(body).digest('base64'),
  };
  const sign = async path => {
    const url = new URL(await S3SigV4Signer.presignUrl({
      method: 'PUT', url: 'https://' + host + path, credentials, headers, expiresSeconds: 30,
    }));
    return url.pathname + url.search;
  };
  const address = await sign('/projects/upload');
  const put = (path, data = body, extra) => send(storage.apiPort, host, path, { method: 'PUT', headers: { ...headers, ...extra }, body: data });
  assert.equal((await put(address, 'bad')).status, 400);
  assert.equal((await put(address, body, { 'content-type': 'text/html' })).status, 403);
  assert.equal((await put(address.replace('upload', 'other'))).status, 403);
  assert.equal((await put(address + '&acl')).status, 403);
  assert.equal((await put(address, body, { 'content-encoding': 'gzip' })).status, 403);
  assert.equal((await put(await sign('/projects/projects/example/manifest.json'))).status, 404);
  assert.equal((await put(await sign('/code/test'))).status, 403);
  assert.equal((await put(address)).status, 200);
  assert.equal((await put(address)).status, 412);
  assert.equal((await signed('garage:3900', '/projects/upload')).body, body);
});

test('validates bucket identities, credentials, root and region, releases the volume after failed startup', async () => {
  for (const bad of [
    { S3_BUCKET_PROJECTS: 'private' }, { S3_REGION: 'other' }, { MOSETTA_STORAGE_ROOT: 'relative' },
    { S3_PUBLIC_READ_ACCESS_KEY_ID: 'incomplete' }, { PLATFORM_INTERNAL_SECRET: '' },
  ]) await assert.rejects(openClusterStore({ ...env, ...bad }));
  const probe = { ...env, MOSETTA_STORAGE_ROOT: join(temp, 'probe') };
  await assert.rejects(startClusterStorage(probe, { ...options, webPort: storage.webPort }), { code: 'EADDRINUSE' });
  const result = await startClusterStorage(probe, options);
  await Promise.all([result.close(), result.close()]);
});
