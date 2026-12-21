import { createHash } from 'node:crypto';
import { DevIconObjects } from '../../dev-runtime/src/devIconObjects';
import { describe, expect, it } from 'vitest';
import { ObservedDisk, contentJournal, openDevDatabase } from './devFixture';
import { DevContentCommands } from '../../dev-runtime/src/devContent';
import { createContentSchemas } from '../../content/src/content';
import { serverSchemaBuilder } from '../../server-action/src/server/server';
import type { TContentMutationResult } from '../../content/src/mutations';
const REF = 'local@1.0.0/Page/component';
const doc = (seq?: number) => ({ id: 'root', reference: REF, pattern: '/article', children: [], ...(seq === undefined ? {} : { seq }) });

function value<T extends object>(result: TContentMutationResult<T>): T {
  expect(result.ok).toBe(true); if (!result.ok) throw new Error(result.code); return result;
}
function fixture() {
  const db = openDevDatabase();
  const pages = new ObservedDisk(); const prefabs = new ObservedDisk(); const app = new ObservedDisk(); app.seed('config.json', '{}');
  let authorized = true; let metadataBlocked = false; let loseIcon = false;
  const persistence = contentJournal(db);
  const schemas = createContentSchemas(serverSchemaBuilder);
  const objects = new DevIconObjects(db, () => {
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
  return { db, pages, prefabs, app, env, persistence, make, commands: make(), icon: (key: string) => db.sql.exec<{ body: string }>('SELECT body FROM dev_site_icon_objects WHERE key = ?', key).toArray()[0]?.body, loseIcon: () => {
    loseIcon = true;
  }, blockMetadata: () => {
    metadataBlocked = true;
  }, failFinal: persistence.failFinal, deny: () => {
    authorized = false;
  } };
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="red"/></svg>';
describe('same-actor managed-local icon engine', () => {
  it('sets/removes under the real local ledger and conserves immutable old pictures', async ()=>{
    const f = fixture(); await f.commands.initialize(); const made = await f.commands.siteIcon({ svg: SVG }); expect(made.icon).toMatch(/^\/favicon.ico/);
    const tag = made.icon!.slice(-12); const before = f.icon('icons/' + tag + '.json'); expect(before).toBeDefined();
    const response = await f.env.iconObjects.fetch('https://icons.local/icons/' + tag + '.json');
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBe('"' + createHash('sha256').update(before).digest('hex') + '"');
    expect(await response.text()).toBe(before);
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
