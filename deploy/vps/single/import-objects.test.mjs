import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const env = {
  S3_BUCKET_PROJECTS: 'projects', S3_BUCKET_CODE: 'code', S3_BUCKET_CODE_PRIVATE: 'private', S3_BUCKET_CDN: 'cdn',
  PLATFORM_DOMAIN: 'test.invalid', PLATFORM_INTERNAL_SECRET: randomUUID(),
  S3_ACCESS_KEY_ID: 'owner', S3_SECRET_ACCESS_KEY: randomUUID(),
};
const directory = fileURLToPath(new URL('.', import.meta.url));
let migrate, openClusterStore, source, temp;

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'import-objects-'));
  const { build } = createRequire(new URL('../../../packages/vps/package.json', import.meta.url))('esbuild');
  const outfile = join(temp, 'migration.mjs');
  await build({
    bundle: true, platform: 'node', format: 'esm', outfile,
    stdin: {
      resolveDir: directory,
      contents: "export * from './cluster-storage.mjs'; export { migrate } from './import-objects.mjs';",
    },
  });
  const api = await import(pathToFileURL(outfile).href);
  ({ migrate, openClusterStore } = api);
  source = await api.startClusterStorage({ ...env, MOSETTA_STORAGE_ROOT: join(temp, 'source') }, {
    host: '127.0.0.1', apiPort: 0, webPort: 0,
  });
  env.S3_INTERNAL_ENDPOINT = 'http://127.0.0.1:' + source.apiPort;
});

after(async () => {
  if (source) await source.close();
  if (temp) await rm(temp, { recursive: true, force: true });
});

async function freshDestination(name) {
  const root = join(temp, name);
  await mkdir(root);
  return { ...env, MOSETTA_STORAGE_ROOT: root };
}

test('migrates all buckets, rechecks warmed bytes, reconciles updates and deletes before sealing once', async () => {
  const target = await freshDestination('destination');
  const sealed = join(target.MOSETTA_STORAGE_ROOT, '.sealed.json');
  const key = 'archive/δοκιμή & @foo+bar %2F ?#.js';
  const original = gzipSync('export default "hello"');
  const modified = new Date('2026-03-15T12:34:56.123Z');
  await source.store.put('projects', 'version', 'old');
  await source.store.put('projects', 'version/a', 'remove-me');
  await source.store.put('code', key, original, {
    importETag: '"prior"', importLastModified: modified,
    contentType: 'text/javascript', cacheControl: 'max-age=123',
    metadata: { 'content-encoding': 'gzip', 'x-amz-meta-v': 'ok' },
  });
  await source.store.put('private', key, 'hidden');
  await source.store.put('cdn', 'empty', '');
  await migrate(target, 'survey');
  await assert.rejects(access(join(target.MOSETTA_STORAGE_ROOT, '.import.json')));
  await migrate(target, 'warm');
  await assert.rejects(access(sealed));
  await migrate(target, 'warm');
  const before = await openClusterStore(target);
  try {
    assert.equal(await (await before.get('projects', 'version')).text(), 'old');
    assert.equal((await before.head('projects', 'version/a')).status, 200);
  } finally { before.close(); }

  await source.store.put('projects', 'version', 'new');
  await source.store.delete('projects', 'version/a');
  await source.store.put('cdn', 'added', 'new asset');
  await migrate(target, 'seal');
  const { manifest } = JSON.parse(await readFile(sealed, 'utf8'));
  assert.equal(manifest.code[0].sha256, createHash('sha256').update(original).digest('hex'));
  assert.equal(manifest.projects.length, 1);
  assert.equal(manifest.cdn.length, 2);
  const after = await openClusterStore(target);
  try {
    const file = await after.get('code', key);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), original);
    assert.equal(file.headers.get('etag'), '"prior"');
    assert.equal(file.headers.get('content-type'), 'text/javascript');
    assert.equal(file.headers.get('cache-control'), 'max-age=123');
    assert.equal(file.headers.get('content-encoding'), 'gzip');
    assert.equal(file.headers.get('x-amz-meta-v'), 'ok');
    assert.equal(file.headers.get('last-modified'), modified.toUTCString());
    assert.equal(await (await after.get('private', key)).text(), 'hidden');
    assert.equal(await (await after.get('projects', 'version')).text(), 'new');
    assert.equal((await after.head('projects', 'version/a')).status, 404);
    assert.equal(await (await after.get('cdn', 'added')).text(), 'new asset');
    assert.equal((await after.head('cdn', 'empty')).headers.get('content-length'), '0');
  } finally { after.close(); }
  for (const mode of ['warm', 'seal']) await assert.rejects(migrate(target, mode), /sealed/);
});

test('refuses a dirty target, changed source or altered local copy without publishing a seal', async () => {
  const dirty = await freshDestination('dirty');
  await writeFile(join(dirty.MOSETTA_STORAGE_ROOT, 'unrelated'), 'keep');
  await assert.rejects(migrate(dirty, 'warm'), /empty/);
  const target = await freshDestination('corrupt');
  await source.store.put('projects', 'bad', '123');
  await migrate(target, 'warm');
  await assert.rejects(migrate({ ...target, S3_BUCKET_CDN: 'other' }, 'seal'), /source changed/);
  const id = createHash('sha256').update('bad').digest('hex');
  const destination = join(target.MOSETTA_STORAGE_ROOT, 'projects', id.slice(0, 2), id);
  const { mtime } = await stat(destination);
  await writeFile(destination, '456');
  await utimes(destination, mtime, mtime);
  await assert.rejects(migrate(target, 'seal'), /checksum/);
  await assert.rejects(access(join(target.MOSETTA_STORAGE_ROOT, '.sealed.json')));
  assert.equal(await (await source.store.get('projects', 'bad')).text(), '123');
});
