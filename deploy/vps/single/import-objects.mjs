// One-way migration into an unused volume. Never issue writes against the source.
// Warm while the old installation serves traffic, then seal with every writer stopped.
import { createHash } from 'node:crypto';
import { get } from 'node:http';
import { Readable } from 'node:stream';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseListing } from '../../../packages/stores/src/listing.ts';
import { safeStoreKey } from '../../../packages/stores/src/capability.ts';
import { S3SigV4Signer } from '../../../packages/s3-media/src/s3Http.ts';
import { retainedMetadata } from '../../../packages/fs-media/src/objectMetadata.ts';
import { openClusterStore } from './cluster-storage.mjs';

function check(value, reason) {
  if (!value) throw Error(reason);
}

async function source(env, bucket, suffix) {
  const url = new URL('/' + bucket + suffix, env.S3_INTERNAL_ENDPOINT);
  check(url.protocol === 'http:' && !url.username && !url.password, 'Expected private HTTP storage');
  const headers = await S3SigV4Signer.signRequest({
    method: 'GET', url: url.href, region: env.S3_REGION || 'auto',
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
  });
  // Read stored bytes directly. Web fetch transparently decompresses encoded objects.
  const reply = await new Promise((resolve, reject) =>
    get(url, { headers, signal: AbortSignal.timeout(120000) }, resolve).once('error', reject));
  if (reply.statusCode !== 200) {
    reply.destroy();
    throw Error('Source read failed (' + reply.statusCode + ')');
  }
  return reply;
}

async function inventory(env, bucket, store) {
  let token = null;
  const files = new Map();
  do {
    const query = new URLSearchParams({ 'list-type': '2' });
    if (token) query.set('continuation-token', token);
    const response = store ? await store.list(bucket, query) : new Response(Readable.toWeb(await source(env, bucket, '/?' + query)));
    const xml = await response.text();
    check(response.ok && xml.includes('</ListBucketResult>'), 'Invalid listing');
    const page = parseListing(xml);
    const dates = [...xml.matchAll(/<Contents>[\s\S]*?<LastModified>([^<]+)<\/LastModified>[\s\S]*?<\/Contents>/g)];
    check(page.contents.length === dates.length && dates.length === (xml.match(/<Contents>/g) ?? []).length, 'Incomplete listing');
    check(Boolean(page.next) === xml.includes('<IsTruncated>true</IsTruncated>') && (!page.next || page.next !== token), 'Invalid continuation');
    for (const [i, { key, size, etag }] of page.contents.entries()) {
      safeStoreKey(key);
      const time = Date.parse(dates[i][1]);
      check(!files.has(key) && Number.isSafeInteger(size) && size >= 0 && etag && Number.isFinite(time), 'Invalid source object');
      files.set(key, { key, size, etag, time });
    }
    token = page.next;
  } while (token);
  return files;
}

async function verify(store, bucket, row) {
  const response = await store.get(bucket, row.key);
  const headers = response.headers;
  check(response.ok && headers.get('etag') === row.etag && Number(headers.get('content-length')) === row.size
    && headers.get('content-type') === row.type && (headers.get('cache-control') ?? '') === row.cache
    && JSON.stringify(retainedMetadata(headers)) === JSON.stringify(row.metadata)
    && headers.get('last-modified') === new Date(row.time).toUTCString(), 'Object metadata mismatch');
  const hash = createHash('sha256');
  for await (const chunk of response.body) hash.update(chunk);
  check(hash.digest('hex') === row.sha256, 'Object checksum mismatch');
}

async function copy(env, bucket, entry, store) {
  const { key, size, etag, time } = entry;
  const reply = await source(env, bucket, '/' + key.split('/').map(encodeURIComponent).join('/'));
  try {
    const headers = new Headers(reply.headers);
    check(headers.get('etag') === etag && Number(headers.get('content-length')) === size, 'Source changed during copy');
    const type = headers.get('content-type') || 'application/octet-stream';
    const cache = headers.get('cache-control') ?? '';
    const metadata = retainedMetadata(headers);
    const hash = createHash('sha256');
    const body = Readable.toWeb(reply).pipeThrough(new TransformStream({
      transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk); },
    }));
    const saved = await store.put(bucket, key, body, {
      importETag: etag, importLastModified: time, contentLength: size, contentType: type, cacheControl: cache, metadata,
    });
    check(saved.ok, 'Cannot import object');
    const row = { ...entry, type, cache, metadata, sha256: hash.digest('hex') };
    await verify(store, bucket, row);
    return row;
  } finally {
    reply.destroy();
  }
}

function same(a, b) {
  return a && b && a.etag === b.etag && a.size === b.size && a.time === b.time;
}

export async function migrate(env, mode) {
  check(['survey', 'warm', 'seal'].includes(mode), 'Expected survey, warm or seal');
  const buckets = ['PROJECTS', 'CODE', 'CODE_PRIVATE', 'CDN'].map(role => env['S3_BUCKET_' + role] || 'mosetta-' + role.toLowerCase().replace('_', '-'));
  check(new Set(buckets).size === 4 && buckets.every(b => /^[a-z0-9][a-z0-9.-]+$/.test(b)), 'Invalid buckets');
  const root = env.MOSETTA_STORAGE_ROOT || '/data/storage';
  const state = join(root, '.import.json');
  const sealed = join(root, '.sealed.json');
  const origin = JSON.stringify([env.S3_INTERNAL_ENDPOINT, buckets]);
  let store, previousState;
  if (mode !== 'survey') {
    check(!existsSync(sealed), 'Cannot reimport over a sealed volume');
    if (!existsSync(state)) {
      check(!readdirSync(root).length, 'Import requires an empty storage volume');
      writeFileSync(state, JSON.stringify({ origin, manifest: {} }), { flag: 'wx', mode: 0o600 });
    }
    previousState = JSON.parse(readFileSync(state));
    check(previousState.origin === origin, 'Import source changed');
    store = await openClusterStore(env);
  }
  const manifest = {};
  try {
    for (const bucket of buckets) {
      const inventoryBefore = await inventory(env, bucket);
      const rows = [...inventoryBefore.values()];
      const bytes = rows.reduce((total, entry) => total + entry.size, 0);
      console.log(bucket, 'objects', rows.length, 'bytes', bytes);
      if (!store) continue;
      const previous = new Map((previousState.manifest[bucket] ?? []).map(row => [row.key, row]));
      let next = 0, copied = 0;
      const complete = [];
      const tasks = Array.from({ length: 6 }, async () => {
        while (next < rows.length) {
          const index = next++;
          const row = rows[index];
          const prior = previous.get(row.key);
          if (same(row, prior)) {
            await verify(store, bucket, prior);
            complete[index] = prior;
          } else {
            complete[index] = await copy(env, bucket, row, store);
            copied++;
          }
        }
      });
      const outcomes = await Promise.allSettled(tasks);
      for (const task of outcomes) if (task.status === 'rejected') throw task.reason;
      if (mode === 'seal') {
        const after = await inventory(env, bucket);
        check(after.size === rows.length && rows.every(row => same(row, after.get(row.key))), 'Source is still changing');
        // Only this unsealed, isolated staging copy may contain stale entries from warm-up.
        for (const key of (await inventory(env, bucket, store)).keys()) {
          if (!after.has(key)) await store.delete(bucket, key);
        }
        const target = await inventory(env, bucket, store);
        check(target.size === rows.length && rows.every(row => {
          const local = target.get(row.key);
          return local && local.etag === row.etag && local.size === row.size;
        }), 'Final inventory mismatch');
      }
      manifest[bucket] = complete;
      console.log(bucket, 'verified', complete.length, 'copied', copied);
    }
    if (store) {
      const output = mode === 'seal' ? sealed : state;
      writeFileSync(output + '.tmp', JSON.stringify({ origin, manifest }), { mode: 0o600, flush: true });
      renameSync(output + '.tmp', output);
    }
  } finally {
    store?.close();
  }
}

if (import.meta.main) {
  migrate(process.env, process.argv[2]).catch(error => {
    // Do not leak object names, credentials or signed requests.
    console.error('Object migration failed', error.code ?? error.name, error.stack?.split('\n').find(line => line.includes('import-objects.mjs:'))?.match(/:\d+:\d+/)?.[0]);
    process.exitCode = 1;
  });
}
