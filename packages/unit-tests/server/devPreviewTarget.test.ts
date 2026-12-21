import { describe, expect, it } from 'vitest';
import { openDevDatabase } from './devFixture';
import { DevContentProject, DEV_CONTENT_PROFILE } from '../../dev-runtime/src/devContent';
import type { IDevContentEnv } from '../../dev-runtime/src/devContent';

async function fixture() {
  const db = openDevDatabase();
  let reads = 0; const disk = { fetch: () => {
    reads++; return Promise.resolve(Response.json([]));
  } };
  const env: IDevContentEnv = { PAGES: disk, PREFABS: disk, DEV_CONTENT_PROFILE, DEV_CONTENT_ROOT: 'a'.repeat(64) };
  const actor = new DevContentProject(db, env);
  const principal = await actor.context(null, true); if (!principal) throw new Error('Missing local writer');
  const state = JSON.parse(db.sql.exec<{ json: string }>('SELECT json FROM dev_content_state').one().json) as { resources: object[] };
  state.resources.push({ resourceId: 'local-resource', incarnation: 'local-incarnation', accessVersion: 1, kind: 'pages', name: 'article', state: 'live' });
  db.sql.exec('UPDATE dev_content_state SET json=?', JSON.stringify(state)); reads = 0;
  return { actor, db, principal, reads: () => reads };
}
describe('same-actor local preview target', () => {
  it('binds the saved tuple and refuses a moved/recreated target before disk access', async () => {
    const f = await fixture(); const target = await f.actor.previewTarget(f.principal, 'pages', 'article'); expect(target).not.toBeNull();
    expect((await f.actor.readManaged('pages/article/drafts/d-000001.json', null, f.principal, target!)).status).toBe(200);
    const before = f.reads(); const state = JSON.parse(f.db.sql.exec<{ json: string }>('SELECT json FROM dev_content_state').one().json) as { resources: { incarnation: string; accessVersion: number }[] };
    state.resources[0].incarnation = 'replacement'; state.resources[0].accessVersion = 2; f.db.sql.exec('UPDATE dev_content_state SET json=?', JSON.stringify(state));
    expect((await f.actor.readManaged('pages/article/drafts/d-000001.json', null, f.principal, target!)).status).toBe(404); expect(f.reads()).toBe(before);
  });
  it('does not extend or reuse a revoked original local principal', async () => {
    const f = await fixture(); const target = await f.actor.previewTarget(f.principal, 'pages', 'article'); await f.actor.revokeSession(f.principal);
    await expect(f.actor.readManaged('pages/article/drafts/d-000001.json', null, f.principal, target!)).rejects.toMatchObject({ status: 403 }); expect(f.reads()).toBe(0);
  });
});
