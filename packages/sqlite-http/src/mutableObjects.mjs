const INIT = `CREATE TABLE IF NOT EXISTS vps_mutable_objects (
  bucket TEXT NOT NULL, object_key TEXT NOT NULL,
  body BLOB, etag TEXT, content_type TEXT, cache_control TEXT,
  PRIMARY KEY (bucket, object_key)
) WITHOUT ROWID`;

const READ = `SELECT body, etag, content_type AS contentType, cache_control AS cacheControl
  FROM vps_mutable_objects WHERE bucket = ? AND object_key = ?`;

const WRITE = `INSERT INTO vps_mutable_objects(bucket, object_key, body, etag, content_type, cache_control)
  VALUES (?,?,?,?,?,?)
  ON CONFLICT(bucket, object_key) DO UPDATE SET body=excluded.body, etag=excluded.etag,
    content_type=excluded.content_type, cache_control=excluded.cache_control
  WHERE vps_mutable_objects.etag IS ?`;

const IMPORT = `INSERT INTO vps_mutable_objects(bucket, object_key, body, etag, content_type, cache_control)
  VALUES (?,?,?,?,?,?) ON CONFLICT(bucket, object_key) DO NOTHING`;

const ABSENT = { body: null, etag: null, contentType: null, cacheControl: null };
function matches(etag, condition, weak = false) {
  if (etag === null) return false;
  if (condition === '*') return true;
  return condition.split(',').some((value) => {
    const tag = value.trim();
    return (weak ? tag.replace(/^W\//, '') : tag) === etag;
  });
}

async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readLegacy(fetchLegacy) {
  const response = await fetchLegacy();
  if (response.status === 404) {
    await response.body?.cancel();
    return ABSENT;
  }
  const etag = response.headers.get('etag');
  if (!response.ok || !etag) {
    await response.body?.cancel();
    throw new Error('Unable to read the existing mutable object');
  }
  return {
    body: new Uint8Array(await response.arrayBuffer()),
    etag,
    contentType: response.headers.get('content-type'),
    cacheControl: response.headers.get('cache-control'),
  };
}

/** Stable logical objects with conditional writes on one primary SQLite database. */
export class SqlMutableObjects {
  #database;

  #initialized;

  constructor(database) {
    this.#database = database;
  }

  ready() {
    this.#initialized ??= this.#database.prepare(INIT).run().catch((error) => {
      this.#initialized = undefined;
      throw error;
    });
    return this.#initialized;
  }

  async #read(bucket, key) {
    await this.ready();
    return this.#database.prepare(READ).bind(bucket, key).first();
  }

  async read(bucket, key, fetchLegacy) {
    const current = await this.#read(bucket, key);
    if (current) return current;
    const legacy = await readLegacy(fetchLegacy);
    // Import each real legacy object once, preserving its ETag. Never record misses from public readers.
    if (legacy.body !== null) {
      await this.#database.prepare(IMPORT).bind(
        bucket, key, legacy.body, legacy.etag, legacy.contentType, legacy.cacheControl,
      ).run();
    }
    return (await this.#read(bucket, key)) ?? legacy;
  }

  async write(bucket, key, data, fetchLegacy) {
    const { body, ifMatch, ifNoneMatch, contentType, cacheControl } = data;
    const sql = await this.#read(bucket, key);
    const current = sql ?? await readLegacy(fetchLegacy);
    if ((ifMatch !== null && !matches(current.etag, ifMatch))
      || (ifNoneMatch !== null && matches(current.etag, ifNoneMatch, true))) return null;
    const next = body === null ? ABSENT : { body, etag: `"${await digest(body)}"`, contentType, cacheControl };
    const written = await this.#database.prepare(WRITE).bind(
      bucket, key, next.body, next.etag, next.contentType, next.cacheControl, current.etag,
    ).run();
    return written.meta.changes === 1 ? next : null;
  }
}

/** The same bytes and ETag are returned by private and public reader paths. */
export function mutableObjectResponse(object, request) {
  if (object.body === null) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  const headers = new Headers({ etag: object.etag, 'cache-control': object.cacheControl ?? 'no-cache' });
  if (object.contentType) headers.set('content-type', object.contentType);
  const ifMatch = request.headers.get('if-match'), ifNoneMatch = request.headers.get('if-none-match');
  if (ifMatch !== null && !matches(object.etag, ifMatch)) return new Response(null, { status: 412, headers });
  if (ifNoneMatch !== null && matches(object.etag, ifNoneMatch, true)) return new Response(null, { status: 304, headers });
  headers.set('content-length', String(object.body.byteLength));
  return new Response(request.method === 'HEAD' ? null : object.body, { headers });
}
