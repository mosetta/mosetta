import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { DevContentProject, DEV_CONTENT_PROFILE } from '../../workerd/src/devContentCommands';
import type { IDevContentEnv } from '../../workerd/src/devContentCommands';
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok'); db.close();
  }
});
async function fixture() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const storage = { sql: { databaseSize: 0, exec<T = Record<string, unknown>>(sql: string, ...values: unknown[]) {
    let rows: Record<string, unknown>[] = [];
    if (!values.length && sql.includes(';')) db.exec(sql);
    else {
      const statement = db.prepare(sql); if (statement.columns().length) rows = statement.all(...values as SQLInputValue[]); else statement.run(...values as SQLInputValue[]);
    }
    return { columnNames: [], rowsRead: rows.length, rowsWritten: 0, toArray: () => rows as T[], one: () => rows[0] as T, *raw<R = unknown[]>() {
      for (const row of rows) yield Object.values(row) as R;
    } };
  } }, transactionSync<T>(run: () => T): T {
    db.exec('BEGIN'); try {
      const result = run(); db.exec('COMMIT'); return result;
    } catch (error) {
      db.exec('ROLLBACK'); throw error;
    }
  } };
  let reads = 0; const disk = { fetch: () => {
    reads++; return Promise.resolve(Response.json([]));
  } };
  const env: IDevContentEnv = { PAGES: disk, PREFABS: disk, DEV_CONTENT_PROFILE, DEV_CONTENT_ROOT: 'a'.repeat(64) };
  const actor = new DevContentProject({ storage, blockConcurrencyWhile: <T>(run: () => Promise<T>) => run() }, env);
  const principal = await actor.context(null, true); if (!principal) throw new Error('Missing local writer');
  const state = JSON.parse((db.prepare('SELECT json FROM dev_content_state').get() as { json: string }).json) as { resources: object[] };
  state.resources.push({ resourceId: 'local-resource', incarnation: 'local-incarnation', accessVersion: 1, kind: 'pages', name: 'article', state: 'live' });
  db.prepare('UPDATE dev_content_state SET json=?').run(JSON.stringify(state)); reads = 0;
  return { actor, db, principal, reads: () => reads };
}
describe('same-actor local preview target', () => {
  it('binds the saved tuple and refuses a moved/recreated target before disk access', async () => {
    const f = await fixture(); const target = await f.actor.previewTarget(f.principal, 'pages', 'article'); expect(target).not.toBeNull();
    expect((await f.actor.readManaged('pages/article/drafts/d-000001.json', null, f.principal, target!)).status).toBe(200);
    const before = f.reads(); const state = JSON.parse((f.db.prepare('SELECT json FROM dev_content_state').get() as { json: string }).json) as { resources: { incarnation: string; accessVersion: number }[] };
    state.resources[0].incarnation = 'replacement'; state.resources[0].accessVersion = 2; f.db.prepare('UPDATE dev_content_state SET json=?').run(JSON.stringify(state));
    expect((await f.actor.readManaged('pages/article/drafts/d-000001.json', null, f.principal, target!)).status).toBe(404); expect(f.reads()).toBe(before);
  });
  it('does not extend or reuse a revoked original local principal', async () => {
    const f = await fixture(); const target = await f.actor.previewTarget(f.principal, 'pages', 'article'); await f.actor.revokeSession(f.principal);
    await expect(f.actor.readManaged('pages/article/drafts/d-000001.json', null, f.principal, target!)).rejects.toMatchObject({ status: 403 }); expect(f.reads()).toBe(0);
  });
});
