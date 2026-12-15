import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FsMediaStore } from '../../../packages/fs-media/src/fsMedia.ts';
import { CodePointerOutbox } from '../../../packages/vps/src/codePointerOutbox.ts';

function server(handle, internal = false) {
  return http.createServer(async (req, res) => {
    try {
      if (!req.url.startsWith('/') || req.url.startsWith('//')) return res.writeHead(400).end();
      // Reconstruct the signed authority only on the private bridge.
      const origin = internal && req.headers['x-mosetta-fs-origin'] === 'provider'
        ? 'https://fs-media.internal' : 'http://' + req.headers.host;
      const request = new Request(origin + req.url, {
        method: req.method, headers: req.headers,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Readable.toWeb(req), duplex: 'half' }),
      });
      const response = await handle(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch (error) {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
      console.warn('Object request failed', error.name);
    }
  });
}

export function storage(env, s3, db) {
  const { S3_BUCKET_CODE: code, S3_BUCKET_CODE_PRIVATE: privateCode, S3_BUCKET_CDN: cdn } = env;
  const store = new FsMediaStore({
    root: '/data/storage', cacheMaxMb: Number(env.FS_CACHE_MAX_MB), s3,
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    readOnly: {
      credentials: { accessKeyId: env.S3_PUBLIC_READ_ACCESS_KEY_ID, secretAccessKey: env.S3_PUBLIC_READ_SECRET_ACCESS_KEY },
      buckets: [code, cdn],
    },
  });
  const outbox = new CodePointerOutbox({
    db, buckets: [code, privateCode],
    onError: (error) => console.warn('Projection failed. Will retry.', error.name),
    write: async ({ bucket, key, body, contentType, cacheControl, signal }) => {
      const result = body === null ? await store.delete(bucket, key, signal)
        : await store.put(bucket, key, body, { contentType, cacheControl, signal });
      if (!result.ok && !(body === null && result.status === 404)) throw new Error('Projection HTTP ' + result.status);
    },
  });
  const publicServer = server(async (request) => {
    const { hostname, pathname } = new URL(request.url);
    const domain = env.PLATFORM_DOMAIN;
    const deny = () => new Response(null, { status: 403 });
    if (hostname === 's3.' + domain) {
      if (!pathname.startsWith('/' + env.S3_BUCKET_PROJECTS + '/')) return deny();
      return store.handlePresigned(request);
    }
    const bucket = hostname === 'code.' + domain ? code : hostname === 'cdn.' + domain ? cdn : null;
    if (!bucket || !['GET', 'HEAD'].includes(request.method)) return deny();
    try {
      const key = decodeURIComponent(pathname.slice(1));
      return await store.get(bucket, key, {
        head: request.method === 'HEAD', range: request.headers.get('range') || undefined,
        ifNoneMatch: request.headers.get('if-none-match') || undefined, ifMatch: request.headers.get('if-match') || undefined,
      });
    } catch (error) {
      if (error instanceof URIError) return deny();
      throw error;
    }
  });
  return { store, outbox, publicServer, privateServer: server(req => store.handle(req), true) };
}
