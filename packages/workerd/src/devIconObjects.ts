import type { DurableObjectState } from 'cloudflare:workers';
import { isIconObjectKey, quotedSha256 } from './devShared';

const CREATE_ICON_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS dev_site_icon_objects (key TEXT PRIMARY KEY, body TEXT NOT NULL, etag TEXT NOT NULL)';
const SELECT_ICON_SQL = 'SELECT body, etag FROM dev_site_icon_objects WHERE key = ?';
const SELECT_BODY_SQL = 'SELECT body FROM dev_site_icon_objects WHERE key = ?';
const UPSERT_ICON_SQL = 'INSERT INTO dev_site_icon_objects (key, body, etag) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, etag = excluded.etag';

/** Private to the managed-local actor. No application SQL or writable APP binding is exposed. */
export class DevIconObjects {
  constructor(
    private readonly storage: DurableObjectState['storage'],
    private readonly current: () => void,
  ) {
    storage.sql.exec(CREATE_ICON_TABLE_SQL);
  }

  readonly fetch = async (input: string | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const key = url.pathname.slice(1);
    if (!isIconObjectKey(key) || url.search || url.hash) {
      return new Response(null, { status: 403 });
    }
    if (request.method === 'GET') {
      return this.handleGet(key);
    }
    if (request.method !== 'PUT') {
      return new Response(null, { status: 403 });
    }
    return this.handlePut(key, await request.text());
  };

  private handleGet(key: string): Response {
    const row = this.storage.transactionSync(() => {
      this.current();
      return this.storage.sql.exec<{ body: string; etag: string }>(SELECT_ICON_SQL, key).toArray()[0];
    });
    if (!row) return new Response(null, { status: 404 });
    return new Response(row.body, { headers: { 'content-type': 'application/json', etag: row.etag } });
  }

  private async handlePut(key: string, body: string): Promise<Response> {
    const etag = await quotedSha256(body);
    return this.storage.transactionSync(() => {
      // The body/hash preparation does not extend the actor's original principal deadline.
      this.current();
      const before = this.storage.sql.exec<{ body: string }>(SELECT_BODY_SQL, key).toArray()[0];
      if (key.startsWith('icons/') && before && before.body !== body) {
        return new Response(null, { status: 409 });
      }
      this.storage.sql.exec(UPSERT_ICON_SQL, key, body, etag);
      return new Response(null, { status: 204 });
    });
  }
}
