// Managed-local site icon storage backed by `ISqlStorage` (no Durable Objects).
import type { ISqlStorage } from './nodeSqlStorage';

const fixed = (key: string) => key === 'icon.json' || key === 'generation.json' || /^icons\/[a-f0-9]{12}\.json$/.test(key);

/** Private to the managed-local content project. No application SQL or writable APP binding is exposed. */
export class DevIconObjects {
  constructor(private readonly storage: ISqlStorage, private readonly current: () => void) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dev_site_icon_objects (key TEXT PRIMARY KEY, body TEXT NOT NULL, etag TEXT NOT NULL)');
  }

  readonly fetch = async (input: string | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const key = url.pathname.slice(1);
    if (!fixed(key) || url.search || url.hash) return new Response(null, { status: 403 });
    if (request.method === 'GET') {
      const row = this.storage.transaction(() => {
        this.current();
        return this.storage.sql
          .exec<{ body: string; etag: string }>('SELECT body, etag FROM dev_site_icon_objects WHERE key = ?', key)
          .toArray()[0];
      });
      return row
        ? new Response(row.body, { headers: { 'content-type': 'application/json', etag: row.etag } })
        : new Response(null, { status: 404 });
    }
    if (request.method !== 'PUT') return new Response(null, { status: 403 });
    const body = await request.text();
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)))]
      .map((one) => one.toString(16).padStart(2, '0'))
      .join('');
    return this.storage.transaction(() => {
      // The body/hash preparation does not extend the actor's original principal deadline.
      this.current();
      const before = this.storage.sql
        .exec<{ body: string }>('SELECT body FROM dev_site_icon_objects WHERE key = ?', key)
        .toArray()[0];
      if (key.startsWith('icons/') && before && before.body !== body) {
        return new Response(null, { status: 409 });
      }
      this.storage.sql.exec(
        'INSERT INTO dev_site_icon_objects (key, body, etag) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, etag = excluded.etag',
        key,
        body,
        '"' + hash + '"',
      );
      return new Response(null, { status: 204 });
    });
  };
}
