import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FsResponseCache } from '../src/fsResponseCache';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-fs-cache-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('FsResponseCache (VPS Layer 1 disk HTML cache behind IResponseCache)', () => {
  it('evicts a missing body when a local cache directory is cleared independently', async () => {
    const dir = makeTempDir();
    const cache = new FsResponseCache({ dir });
    const key = new Request('https://demo.mosetta.link/page');
    await cache.put(key, new Response('body', { headers: { 'cache-control': 'public, max-age=60' } }));
    expect(cache.stats().entries).toBe(1);
    fs.rmSync(dir, { recursive: true });
    expect(await cache.match(key)).toBeUndefined();
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0, diskReads: 1 });
  });

  it('stores HTML bodies on disk, answers 304 from memory LRU with 0 disk reads, and serves 200 from disk', async () => {
    const dir = makeTempDir();
    let clock = 1_000_000;
    const cache = new FsResponseCache({ dir, maxBytes: 1024 * 1024, now: () => clock });

    const key = new Request('https://demo.mosetta.link/?__mosetta_rev=site%3Amain%40ep1%40g1%40http2');
    const html = '<!doctype html><html><body>Hello VPS disk cache</body></html>';
    await cache.put(key, new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=600',
        'x-mosetta-render-cache-control': 'private, no-cache',
        etag: 'W/"abc123def456"',
      },
    }));

    expect(cache.stats().entries).toBe(1);
    expect(cache.stats().bytes).toBe(Buffer.byteLength(html));
    expect(cache.stats().diskReads).toBe(0);

    // No stray .part-* staging files remain on disk
    const rootEntries = fs.readdirSync(dir);
    expect(rootEntries.some((name) => name.startsWith('.part-'))).toBe(false);

    // Conditional 304 hit -> 0 disk reads, 0-byte body, preserves ETag and render cache-control
    const notModified = await cache.matchConditional(key, 'W/"abc123def456"');
    expect(notModified?.status).toBe(304);
    expect(await notModified!.text()).toBe('');
    expect(notModified!.headers.get('etag')).toBe('W/"abc123def456"');
    expect(notModified!.headers.get('x-mosetta-render-cache-control')).toBe('private, no-cache');
    expect(cache.stats().diskReads).toBe(0);
    expect(cache.stats().memoryNotModifiedHits).toBe(1);

    // Strong-quoted or comma-list If-None-Match also matches weak ETag per RFC 9110
    const notModifiedList = await cache.matchConditional(key, '"other", "abc123def456"');
    expect(notModifiedList?.status).toBe(304);
    expect(cache.stats().diskReads).toBe(0);

    // Non-matching If-None-Match reads body from disk and returns 200
    const fullHit = await cache.matchConditional(key, 'W/"stale-tag"');
    expect(fullHit?.status).toBe(200);
    expect(await fullHit!.text()).toBe(html);
    expect(cache.stats().diskReads).toBe(1);

    // Plain match reads body from disk and returns 200
    const plainHit = await cache.match(key);
    expect(plainHit?.status).toBe(200);
    expect(await plainHit!.text()).toBe(html);
    expect(cache.stats().diskReads).toBe(2);

    // Expiration evicts entry on read
    clock += 601_000;
    expect(await cache.matchConditional(key, 'W/"abc123def456"')).toBeUndefined();
    expect(cache.stats().entries).toBe(0);
    expect(cache.stats().bytes).toBe(0);
  });

  it('evicts least-recently-used entries on disk when maxBytes or maxEntries is exceeded', async () => {
    const dir = makeTempDir();
    const cache = new FsResponseCache({ dir, maxBytes: 25, maxEntries: 10 });

    const reqA = new Request('https://demo.mosetta.link/a');
    const reqB = new Request('https://demo.mosetta.link/b');
    const reqC = new Request('https://demo.mosetta.link/c');

    await cache.put(reqA, new Response('0123456789', { headers: { 'cache-control': 'public, max-age=60', etag: 'W/"a"' } }));
    await cache.put(reqB, new Response('abcdefghij', { headers: { 'cache-control': 'public, max-age=60', etag: 'W/"b"' } }));
    expect(cache.stats().bytes).toBe(20);

    // Touch A via 304 so B becomes the oldest entry
    expect((await cache.matchConditional(reqA, 'W/"a"'))?.status).toBe(304);

    // Inserting C (10 bytes -> 30 > 25) evicts B while keeping A and C
    await cache.put(reqC, new Response('klmnopqrst', { headers: { 'cache-control': 'public, max-age=60', etag: 'W/"c"' } }));
    expect(cache.stats().entries).toBe(2);
    expect(cache.stats().bytes).toBe(20);
    expect(await cache.match(reqB)).toBeUndefined();
    expect(await (await cache.match(reqA))!.text()).toBe('0123456789');
    expect(await (await cache.match(reqC))!.text()).toBe('klmnopqrst');
  });

  it('ignores private, no-store, and zero-TTL responses', async () => {
    const dir = makeTempDir();
    const cache = new FsResponseCache({ dir, maxBytes: 1024 });
    await cache.put(new Request('https://demo.mosetta.link/p1'), new Response('secret', { headers: { 'cache-control': 'private, no-store' } }));
    await cache.put(new Request('https://demo.mosetta.link/p2'), new Response('zero', { headers: { 'cache-control': 'public, max-age=0' } }));
    expect(cache.stats().entries).toBe(0);
    expect(cache.stats().bytes).toBe(0);
  });
});
