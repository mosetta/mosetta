import { DevIconObjects } from '../../workerd/src/devIconObjects';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { DevContentCommands } from '../../workerd/src/devContentCommands';
import type { IDevContentPersistence } from '../../workerd/src/devContentCommands';
import { createContentSchemas } from '../../content/src/content';
import { serverSchemaBuilder } from '../../server-action/src/server/server';
import type { TContentMutationResult } from '../../content/src/mutations';
const REF = '_ns_local_t_component_n_Page_v_1_0_0';
const doc = (seq?: number) => ({ id: 'root', reference: REF, pattern: '/article', children: [], ...(seq === undefined ? {} : { seq }) });
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok'); db.close();
  }
});
class Disk {
  readonly data = new Map<string, string>();

  writes = 0;

  failAfterPut?: () => void;

  fetch = (input: string | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init); const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
    if (request.method === 'PUT') return request.text().then((body) => {
      this.data.set(key, body); this.writes++; this.failAfterPut?.(); return new Response(null, { status: 204 });
    });
    if (request.method === 'DELETE') {
      this.data.delete(key); this.writes++; return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (!key || key.endsWith('/')) {
      const entries = new Map<string, string>();
      for (const name of this.data.keys()) if (name.startsWith(key)) {
        const rest = name.slice(key.length); const first = rest.split('/')[0]; entries.set(first, rest.includes('/') ? 'directory' : 'file');
      }
      return Promise.resolve(Response.json([...entries].map(([name, type]) => ({ name, type }))));
    }
    const body = this.data.get(key);
    return Promise.resolve(body === undefined ? new Response(null, { status: 404 }) : new Response(body, { headers: { 'content-length': String(body.length), 'last-modified': 'fixed' } }));
  };
}
function value<T extends object>(result: TContentMutationResult<T>): T {
  expect(result.ok).toBe(true); if (!result.ok) throw new Error(result.code); return result;
}
function fixture() {
  const db = new DatabaseSync(':memory:'); databases.push(db); db.exec('CREATE TABLE state (id INTEGER PRIMARY KEY,json TEXT)');
  const pages = new Disk(); const prefabs = new Disk(); const app = new Disk(); app.data.set('config.json', '{}');
  let failFinal = false; let authorized = true; let metadataBlocked = false; let loseIcon = false;
  const persistence: IDevContentPersistence = { read: () => {
    const held = db.prepare('SELECT json FROM state WHERE id=1').get(); return held ? JSON.parse(String(held.json)) as ReturnType<IDevContentPersistence['read']> : null;
  },
  write: (state) => {
    db.prepare('INSERT INTO state(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(JSON.stringify(state)); if (failFinal && state.active === null && state.operations.at(-1)?.state === 'completed') throw new Error('Lost local metadata reply');
  } };
  const schemas = createContentSchemas(serverSchemaBuilder);
  const storage = { sql: { exec: (query: string, ...bindings: unknown[]) => {
    const statement = db.prepare(query); const rows = statement.columns().length ? statement.all(...bindings as never[]) : (statement.run(...bindings as never[]), []);
    return { toArray: () => rows };
  } }, transactionSync: <T>(run: () => T): T => {
    db.exec('BEGIN'); try {
      const result = run(); db.exec('COMMIT'); return result;
    } catch (error) {
      db.exec('ROLLBACK'); throw error;
    }
  } };
  const objects = new DevIconObjects(storage as never, () => {
    if (!authorized || metadataBlocked) throw new Error('Current local principal/metadata fence');
  });
  const env = { PAGES: pages, PREFABS: prefabs, APP: app, iconObjects: { fetch: async (input: string | Request, init?: RequestInit) => {
    const response = await objects.fetch(input, init); if (loseIcon && new Request(input, init).method === 'PUT') throw new Error('Unknown applied local icon reply'); return response;
  } } };
  const catalogue = { descriptors: () => Promise.resolve([{ id: REF, reference: { namespace: 'local', type: 'component' as const, name: 'Page', version: '1.0.0' } }]) };
  const make = () => new DevContentCommands(persistence, 'local-root', env, schemas, catalogue, () => {
    if (!authorized) throw new Error('Local authority expired');
    if (metadataBlocked) throw new Error('Metadata outcome is uncertain');
  });
  return { db, pages, prefabs, app, env, persistence, make, commands: make(), icon: (key: string) => db.prepare('SELECT body FROM dev_site_icon_objects WHERE key = ?').get(key)?.body as string | undefined, loseIcon: () => {
    loseIcon = true;
  }, blockMetadata: () => {
    metadataBlocked = true;
  }, failFinal: () => {
    failFinal = true;
  }, deny: () => {
    authorized = false;
  } };
}


const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="red"/></svg>';
describe('same-actor managed-local icon engine', ()=>{
  it('sets/removes under the real local ledger and conserves immutable old pictures', async ()=>{
    const f = fixture(); await f.commands.initialize(); const made = await f.commands.siteIcon({ svg: SVG }); expect(made.icon).toMatch(/^\/favicon.ico/);
    const tag = made.icon!.slice(-12); const before = f.icon('icons/' + tag + '.json'); expect(before).toBeDefined();
    expect(await f.commands.siteIcon({ remove: true })).toEqual({ icon: null }); expect(f.icon('icon.json')).toBe('null'); expect(f.icon('icons/' + tag + '.json')).toBe(before);
    const state = f.persistence.read()!; expect(state.active).toBeNull(); expect(state.operations.at(-1)).toMatchObject({ action: 'site-icon', state: 'completed' }); expect(state.operations.at(-1)?.plan).toBeDefined();
  });
  it('holds the shared content fence after an unknown icon disk write, including a new engine after restart', async ()=>{
    const f = fixture(); await f.commands.initialize(); const made = value(await f.commands.create({ kind: 'pages', name: 'article', scopeId: 'common', document: doc() }));
    f.loseIcon(); await expect(f.commands.siteIcon({ svg: SVG })).rejects.toMatchObject({ status: 503 });
    expect(f.persistence.read()!.active).not.toBeNull(); const puts = f.pages.writes;
    await expect(f.commands.publish({ target: made.target, draftId: made.draftId })).rejects.toMatchObject({ status: 503 }); expect(f.pages.writes).toBe(puts);
    await expect(f.make().initialize()).rejects.toMatchObject({ status: 503 }); expect(()=>f.make().assertQuiescent()).toThrow();
  });
  it('holds the shared fence after a lost icon completion metadata reply', async ()=>{
    const f = fixture(); await f.commands.initialize(); f.failFinal(); await expect(f.commands.siteIcon({ svg: SVG })).rejects.toMatchObject({ status: 503 });
    expect(f.persistence.read()!.operations.at(-1)?.state).toBe('uncertain'); expect(f.persistence.read()!.active).not.toBeNull();
  });
  it('cancels definite icon input refusal and never creates a caller-specified write path', async ()=>{
    const f = fixture(); await f.commands.initialize(); await expect(f.commands.siteIcon({ svg: '<script>bad</script>' })).rejects.toMatchObject({ status: 400 }); expect(f.persistence.read()!.active).toBeNull(); expect(f.app.writes).toBe(0);
    await expect(f.commands.siteIcon({ svg: SVG, key: 'tasks/private' } as never)).rejects.toMatchObject({ status: 400 }); expect(f.app.writes).toBe(0);
    expect((await f.commands.siteIcon({ svg: SVG })).icon).toMatch(/^\/favicon.ico/);
  });
  it('checks the current trusted local principal and metadata fence before any new I/O', async ()=>{
    const f = fixture(); await f.commands.initialize(); f.blockMetadata(); await expect(f.commands.siteIcon({ svg: SVG })).rejects.toThrow('Metadata outcome'); expect(f.app.writes).toBe(0);
    const g = fixture(); await g.commands.initialize(); g.deny(); await expect(g.commands.siteIcon({ svg: SVG })).rejects.toThrow('Local authority'); expect(g.app.writes).toBe(0);
  });
});
