# @mosetta/fs-media

Node.js 22.13+ path-style object storage for Mosetta connectors and media clients.
Use one process per private, case-sensitive filesystem root. Object bytes live at
`<root>/<bucket>/<key>`. The root also contains a private SQLite index with ETags,
MIME types, cache policy, pending renames and LRU order. Keep the index together
with the files when taking local snapshots. Never serve the root as a public directory.

```ts
import { FsMediaStore } from '@mosetta/fs-media';

const store = new FsMediaStore({
  root: '/data/storage',
  credentials: { accessKeyId, secretAccessKey },
});
const put = await store.put('code', 'projects/news/index.json', '{}', {
  contentType: 'application/json',
  cacheControl: 'no-cache',
  ifNoneMatch: '*',
});
if (put.ok) {
  const etag = put.headers.get('etag');
  const current = await store.get('code', 'projects/news/index.json', { ifMatch: etag! });
  console.log(await current.text());
}
store.close();
```

The programmatic API trusts the caller. Keys are raw S3 keys. Empty segments,
dot segments, backslashes, control characters, symlinks and hard links are rejected.
Keys must fit the host filesystem and an object cannot also be a directory.
Writes hash a staged stream before committing an atomic rename. Conditional writes
return 412 on conflicts. Reads support ETags, HEAD and a single byte range.

## HTTP access

* Pass internal path-style requests to `handle(request)`. It checks SigV4 request
  headers with region `auto`, including the signed payload digest when present.
  A separate `readOnly: { credentials, buckets }` permits GET and HEAD for the
  named public buckets. The main identity also supports DELETE and ListObjectsV2.
* Expose only `handlePresigned(request)` to browsers. Preserve the signed host,
  path and query. Use `presign({ endpoint, method, bucket, key, headers, expiresSeconds })`
  with PUT or GET. For uploads, sign the exact content length, type,
  `x-amz-checksum-sha256` (base64) and `if-none-match: *` when issuing a ticket.
  A signed URL is a bearer credential until expiry. Avoid logging its query.

## Optional S3 source of truth

Pass `s3: { internalEndpoint, region, credentials }` with the upstream account and
`cacheMaxMb` with the cache budget in MiB (default 512, zero disables caching).
Provision the same bucket names in S3. Use a fresh cache root when switching from
local-only storage or changing the S3 endpoint. Changing this setting does not
migrate existing data.

An upstream write must succeed before the new bytes become visible locally.
The cache keeps upstream ETags. Immutable objects can be served entirely from disk,
other entries are revalidated by HEAD. Listings always query S3. The LRU limit
covers retained object bytes. Reserve extra space for metadata and in-flight
uploads. Reads larger than the limit and partial range responses bypass cache fills.
