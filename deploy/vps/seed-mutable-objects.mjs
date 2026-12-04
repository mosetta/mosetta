import { SqlMutableObjects } from '../../packages/sqlite-http/src/mutableObjects.mjs';
import { isCodePointer, isContentPointer } from '../../packages/vps/src/mutableObjectKeys.mjs';

/** Seed uses the same primary object rows as runtime, with the original Garage objects as fallback. */
export function withMutableObjects(s3, db, roles) {
  const { enabled, codeBucket, codePrivateBucket, projectsBucket } = roles;
  if (!enabled) return s3;
  const objects = new SqlMutableObjects({
    prepare(sql) {
      return {
        run: () => db.run(sql, []),
        bind(...args) {
          return {
            first: async () => (await db.query(sql, args))[0] ?? null,
            run: () => db.run(sql, args),
          };
        },
      };
    },
  });
  const managed = (bucket, key) => (bucket === codeBucket || bucket === codePrivateBucket) && isCodePointer(key)
    || bucket === projectsBucket && isContentPointer(key);
  const legacy = (bucket, key) => () => s3.request('GET', bucket, key);
  const read = (bucket, key) => objects.read(bucket, key, legacy(bucket, key));
  return {
    async headObject(bucket, key) {
      if (!managed(bucket, key)) return s3.headObject(bucket, key);
      const { etag } = await read(bucket, key);
      return { ok: etag !== null, status: etag !== null ? 200 : 404, etag };
    },
    async getObject(bucket, key) {
      if (!managed(bucket, key)) return s3.getObject(bucket, key);
      const { etag, body } = await read(bucket, key);
      return { ok: body !== null, status: body !== null ? 200 : 404, text: body ? new TextDecoder().decode(body) : '', etag };
    },
    async putObject(bucket, key, bytes, options = {}) {
      if (!managed(bucket, key)) return s3.putObject(bucket, key, bytes, options);
      const { etag } = await read(bucket, key);
      if (options.onlyIfMissing && etag !== null) return { etag };
      const written = await objects.write(bucket, key, {
        body: bytes,
        ifMatch: etag,
        ifNoneMatch: etag === null ? '*' : null,
        contentType: options.contentType ?? null,
        cacheControl: options.cacheControl ?? null,
      }, legacy(bucket, key));
      if (!written) {
        const winner = options.onlyIfMissing ? await read(bucket, key) : null;
        if (winner?.etag) return { etag: winner.etag };
        throw new Error(`Seed target ${bucket}/${key} changed during upload`);
      }
      return { etag: written.etag };
    },
  };
}
