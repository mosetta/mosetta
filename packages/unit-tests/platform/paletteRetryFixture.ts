import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsMediaStore } from '../../fs-media/src/fsMedia';
import { S3Client } from '../../s3-media/src/s3Client';
import { declareAtomicReleaseStore, RELEASE_STORE_CONTRACT_KEY } from '../../stores/src/releaseContract.mjs';

/** Same durable origin. Exercise the filesystem directly and through real signed S3 requests. */
export function paletteRetryStore(adapter: 'fs' | 's3') {
  const root = mkdtempSync(join(tmpdir(), 'palette-retry-'));
  const credentials = { accessKeyId: 'fixture', secretAccessKey: 'synthetic' };
  const origin = new FsMediaStore({ root, credentials });
  const client = adapter === 'fs' ? origin : new S3Client({
    internalEndpoint: 'https://storage.test/', credentials,
    fetch: (input, init) => origin.handle(new Request(input, init)),
  });
  const writes: string[] = [];
  let stop = '';
  async function send(request: Request): Promise<Response> {
    const key = decodeURIComponent(new URL(request.url).pathname).slice('/code/'.length);
    if (request.method === 'GET') {
      const result = await client.get('code', key);
      return key.endsWith('/' + RELEASE_STORE_CONTRACT_KEY) ? declareAtomicReleaseStore(result) : result;
    }
    if (request.method !== 'PUT') throw new Error('Unexpected request');
    if (key === stop && key.endsWith('/index.json') && !key.includes('/deps/')) return new Response(null, { status: 503 });
    const result = await client.put('code', key, new Uint8Array(await request.arrayBuffer()), {
      ifMatch: request.headers.get('if-match') ?? undefined,
      ifNoneMatch: request.headers.has('if-none-match') ? '*' : undefined,
    });
    if (result.ok) writes.push(key);
    if (key === stop) throw new Error('Lost acknowledgement');
    return result;
  }
  return {
    send, writes, origin,
    interrupt: (key: string) => {
      stop = key;
    },
    close: () => {
      origin.close();
      rmSync(root, { force: true, recursive: true });
    },
  };
}
