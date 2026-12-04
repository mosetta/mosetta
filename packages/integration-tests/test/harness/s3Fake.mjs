import http from 'node:http';
import crypto from 'node:crypto';
import { RELEASE_STORE_CONTRACT_HEADER, RELEASE_STORE_CONTRACT_KEY, RELEASE_STORE_CONTRACT_VERSION } from '../../../stores/src/releaseContract.mjs';

/**
 * An S3-compatible store FOR TESTS, in memory — what a self-hosted installation keeps its bytes in
 * (MinIO and the like): path-style addresses (`/<bucket>/<key>`), GET / HEAD / PUT / DELETE, a
 * listing (`?list-type=2&prefix=`, answered in the JSON form the store handles read alongside the
 * XML), the write conditions (`If-Match`, `If-None-Match`), and the object's content type and cache
 * policy kept with it. Writes need a signature (an `Authorization` header — not verified: the
 * signing is the stores package's own business, tested there); reads of a bucket named public are
 * open, like a bucket behind a CDN.
 */
export async function startS3Fake({ port = 0, publicBuckets = [] } = {}) {
  /** `${bucket}/${key}` → { body, etag, contentType, cacheControl } */
  const objects = new Map();
  const open = new Set(publicBuckets);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://s3.local');
    const [, bucket, ...rest] = url.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    const signed = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('AWS4-HMAC-SHA256');
    const answer = (status, body = '', headers = {}) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    if (!bucket) return answer(400, 'no bucket');
    if (req.method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
      if (!signed && !open.has(bucket)) return answer(403, 'AccessDenied');
      const prefix = url.searchParams.get('prefix') ?? '';
      const contents = [...objects.entries()]
        .filter(([k]) => k.startsWith(`${bucket}/${prefix}`))
        .map(([k, o]) => ({ Key: k.slice(bucket.length + 1), Size: o.body.length, ETag: o.etag }))
        .sort((a, b) => a.Key.localeCompare(b.Key));
      return answer(200, JSON.stringify({ Contents: contents }), { 'content-type': 'application/json' });
    }
    const id = `${bucket}/${key}`;
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!signed && !open.has(bucket)) return answer(403, 'AccessDenied');
      const held = objects.get(id);
      if (key === RELEASE_STORE_CONTRACT_KEY || key.endsWith('/' + RELEASE_STORE_CONTRACT_KEY)) {
        res.setHeader(RELEASE_STORE_CONTRACT_HEADER, RELEASE_STORE_CONTRACT_VERSION);
      }
      if (!held) return answer(404, 'NoSuchKey');
      if (req.headers['if-none-match'] === held.etag) return answer(304, '', { etag: held.etag });
      const headers = { etag: held.etag, 'content-length': String(held.body.length), 'access-control-allow-origin': '*' };
      if (held.contentType) headers['content-type'] = held.contentType;
      if (held.cacheControl) headers['cache-control'] = held.cacheControl;
      res.writeHead(200, headers);
      return res.end(req.method === 'HEAD' ? undefined : held.body);
    }
    if (!signed) return answer(403, 'AccessDenied');
    if (req.method === 'DELETE') {
      objects.delete(id);
      return answer(204);
    }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const held = objects.get(id);
        const ifMatch = req.headers['if-match'];
        const ifNoneMatch = req.headers['if-none-match'];
        if (ifNoneMatch === '*' && held) return answer(412, 'PreconditionFailed');
        if (ifMatch && (!held || held.etag !== ifMatch)) return answer(412, 'PreconditionFailed');
        const body = Buffer.concat(chunks);
        const etag = `"${crypto.createHash('md5').update(body).digest('hex')}"`;
        objects.set(id, { body, etag, contentType: req.headers['content-type'] ?? null, cacheControl: req.headers['cache-control'] ?? null });
        return answer(200, '', { etag });
      });
      return undefined;
    }
    return answer(405, 'MethodNotAllowed');
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    /** an object's text, or null */
    text: (bucket, key) => objects.get(`${bucket}/${key}`)?.body.toString('utf8') ?? null,
    /** the keys a bucket holds under a prefix */
    keys: (bucket, prefix = '') => [...objects.keys()].filter((k) => k.startsWith(`${bucket}/${prefix}`)).map((k) => k.slice(bucket.length + 1)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
