import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { DevProjectMemory } from '../../workerd/src/devProjectMemory';
import { DevContentProject, DEV_CONTENT_PROFILE } from '../../workerd/src/devContentCommands';
import type { IDevContentEnv } from '../../workerd/src/devContentCommands';
import worker from '../../workerd/src/devWorker';
import { signRequest } from '../../stores/src/sigv4';
import type { IProjectMemoryTarget } from '../../content/src/projectMemory';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok'); db.close();
  }
});
function sqlite() {
  const db = new DatabaseSync(':memory:'); databases.push(db); db.exec('PRAGMA foreign_keys=ON');
  let afterClaim: (() => void) | null = null; let loseCommit = false;
  const storage = {
    sql: { databaseSize: 0, exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      let records: Record<string, unknown>[] = []; let written = 0;
      if (!bindings.length && query.includes(';')) db.exec(query);
      else {
        const statement = db.prepare(query);
        if (statement.columns().length) records = statement.all(...bindings as SQLInputValue[]);
        else written = Number(statement.run(...bindings as SQLInputValue[]).changes);
      }
      if (query.startsWith('UPDATE dev_memory_state SET active=?') && afterClaim) {
        const run = afterClaim; afterClaim = null; run();
      }
      const typed = records as T[];
      return { columnNames: Object.keys(records[0] ?? {}), rowsRead: records.length, rowsWritten: written,
        toArray: () => typed, one: () => {
          if (typed.length !== 1) throw new Error('Expected one row'); return typed[0];
        },
        raw: function* <R = unknown[]>() {
          for (const row of records) yield Object.values(row) as R;
        } };
    } },
    transactionSync<T>(run: () => T): T {
      db.exec('BEGIN'); let committed = false;
      try {
        const result = run(); db.exec('COMMIT'); committed = true;
        if (loseCommit && db.prepare('SELECT count(*) AS n FROM dev_memory_documents').get()!.n) {
          loseCommit = false; throw new Error('Lost storage completion after real SQL commit');
        }
        return result;
      } catch (error) {
        if (!committed) db.exec('ROLLBACK'); throw error;
      }
    },
  };
  return { db, storage, afterClaim: (run: () => void) => {
    afterClaim = run;
  }, loseCommit: () => {
    loseCommit = true;
  } };
}
function engine() {
  const f = sqlite(); let allowed = true; let contentActive = false;
  const make = () => new DevProjectMemory(f.storage, 'a'.repeat(64), () => {
    if (!allowed) throw new Error('Expired local session');
  }, () => {
    if (contentActive) throw new Error('Uncertain content operation');
  });
  return { ...f, memory: make(), make, revoke: () => {
    allowed = false;
  }, holdContent: () => {
    contentActive = true;
  } };
}
function made(value: unknown): { target: IProjectMemoryTarget; rev: number } {
  const parsed = JSON.parse(JSON.stringify(value)) as { ok: boolean; target: IProjectMemoryTarget; rev: number };
  expect(parsed.ok).toBe(true); return parsed;
}

function actorFixture() {
  const f = sqlite();
  const disk = { fetch: () => Promise.resolve(Response.json([])) };
  const read = { accessKeyId: 'LOCALREAD', secretAccessKey: 'synthetic-read' };
  const write = { accessKeyId: 'LOCALWRITE', secretAccessKey: 'synthetic-write' };
  const origin = 'http://127.0.0.1:49999';
  const env: IDevContentEnv & { PROVIDERS: string } = { DEFAULT_PROVIDER_ORIGIN: origin + '/', PAGES: disk, PREFABS: disk,
    DEV_CONTENT_PROFILE, DEV_CONTENT_ROOT: 'a'.repeat(64), DEV_CONTENT_BOOTSTRAP: 'b'.repeat(96), DEV_CONTENT_BOOTSTRAP_EXPIRES: String(Date.now() + 60_000),
    PROVIDERS: JSON.stringify([read, write].map((credentials, index) => ({ name: 'dev', store: 'content', intent: index ? 'read-write' : 'read', connector: { transport: 's3', endpoint: origin + '/__mosetta_s3__/', bucket: 'content', credentials } }))) };
  const actor = new DevContentProject({ storage: f.storage, blockConcurrencyWhile: <T>(run: () => Promise<T>) => run() }, env);
  Object.assign(env, { DEV_CONTENT_PROJECT: { idFromName: (name: string) => name, get: () => actor } });
  return { ...f, env, actor, origin, read, write };
}

describe('private local project metadata SQL', () => {
  it('runs notes, links and journal workflows with explicit scope, stable ownership and revision CAS across restart', async () => {
    const f = engine();
    expect(await f.memory.command({ action: 'readNotes', input: {} })).toEqual({ notes: null });
    const notes = made(await f.memory.command({ action: 'createNotes', input: { scopeId: 'common', text: 'First' } }));
    expect(await f.memory.command({ action: 'saveNotes', input: { target: notes.target, rev: 1, text: 'Second' } })).toEqual({ ok: true, target: notes.target, rev: 2 });
    expect(await f.memory.command({ action: 'saveNotes', input: { target: notes.target, rev: 1, text: 'Stale' } })).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await f.memory.command({ action: 'editNotes', input: { target: notes.target, text: 'Unversioned replacement' } })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(await f.memory.command({ action: 'editNotes', input: { target: notes.target, rev: 2, append: ' line' } })).toEqual({ ok: true, target: notes.target, rev: 3 });
    const link = made(await f.memory.command({ action: 'linkResource', input: { scopeId: 'common', link: { kind: 'web', url: 'https://example.org/reference' } } }));
    const entry = made(await f.memory.command({ action: 'addJournal', input: { scopeId: 'common', source: 'editor', action: 'save', summary: 'Saved notes' } }));
    const restarted = f.make();
    expect(await restarted.command({ action: 'readNotes', input: {} })).toMatchObject({ notes: { text: 'Second\n line', rev: 3, target: notes.target } });
    expect(await restarted.command({ action: 'listResources', input: {} })).toMatchObject({ resources: [{ target: link.target, removable: true }] });
    expect(await restarted.command({ action: 'readJournal', input: {} })).toMatchObject({ entries: [{ target: entry.target, summary: 'Saved notes' }] });
    const moved = made(await restarted.command({ action: 'move', input: { kind: 'notes', target: notes.target, scopeId: 'common' } }));
    expect(moved.target).toEqual({ ...notes.target, accessVersion: 2 });
    expect(await restarted.command({ action: 'delete', input: { kind: 'notes', target: notes.target } })).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await restarted.command({ action: 'delete', input: { kind: 'notes', target: moved.target } })).toEqual({ ok: true, target: moved.target });
    const replaced = made(await restarted.command({ action: 'createNotes', input: { scopeId: 'common', text: 'New incarnation' } }));
    expect(replaced.target.incarnation).not.toBe(notes.target.incarnation);
    await restarted.command({ action: 'unlinkResource', input: { target: link.target } });
    await restarted.command({ action: 'delete', input: { kind: 'journal', target: entry.target } });
    expect(await restarted.command({ action: 'listResources', input: {} })).toEqual({ resources: [] });
    expect(await restarted.command({ action: 'readJournal', input: {} })).toEqual({ entries: [] });
  });
  it('rejects missing/foreign scopes, forged owner selectors and unchecked GitHub installations without creating documents', async () => {
    const f = engine();
    await expect(f.memory.command({ action: 'createNotes', input: { text: 'No implicit common' } })).rejects.toThrow();
    await expect(f.memory.command({ action: 'createNotes', input: { scopeId: 'common', text: 'Forged', personId: 'Owner' } })).rejects.toThrow();
    expect(await f.memory.command({ action: 'createNotes', input: { scopeId: 'foreign', text: 'No' } })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(await f.memory.command({ action: 'linkResource', input: { scopeId: 'common', link: { kind: 'github', fullName: 'foreign/private', installationId: 123 } } })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(f.db.prepare('SELECT count(*) AS n FROM dev_memory_documents').get()!.n).toBe(0);
  });
  it.each(['revoked', 'expired'])('rechecks the real actor session %s after planning and before the actual SQL write', async (reason) => {
    const f = actorFixture(); const principal = await f.actor.context(null, true); if (!principal) throw new Error('No fixture writer');
    f.afterClaim(() => {
      if (reason === 'revoked') f.db.prepare('DELETE FROM dev_content_sessions WHERE hash=?').run(principal.session);
      else f.db.prepare('UPDATE dev_content_sessions SET expires_at=0 WHERE hash=?').run(principal.session);
    });
    expect((await f.actor.projectMemory(principal, { action: 'createNotes', input: { scopeId: 'common', text: 'Must never commit' } })).status).toBe(503);
    expect(f.db.prepare('SELECT count(*) AS n FROM dev_memory_documents').get()!.n).toBe(0);
    expect(f.db.prepare('SELECT active FROM dev_memory_state').get()!.active).toBeTypeOf('string');
  });
  it('retains an unknown committed outcome and blocks reads, writes and restart without replay', async () => {
    const f = engine(); f.loseCommit();
    await expect(f.memory.command({ action: 'createNotes', input: { scopeId: 'common', text: 'Possibly committed' } })).rejects.toMatchObject({ status: 503 });
    expect(f.db.prepare('SELECT count(*) AS n FROM dev_memory_documents').get()!.n).toBe(1);
    expect(f.db.prepare('SELECT state FROM dev_memory_operations').get()!.state).toBe('uncertain');
    await expect(f.memory.command({ action: 'readNotes', input: {} })).rejects.toMatchObject({ status: 503 });
    await expect(f.memory.command({ action: 'addJournal', input: { scopeId: 'common', source: 'editor', action: 'retry', summary: 'No replay' } })).rejects.toMatchObject({ status: 503 });
    await expect(f.make().command({ action: 'readNotes', input: {} })).rejects.toMatchObject({ status: 503 });
    expect(f.db.prepare('SELECT count(*) AS n FROM dev_memory_operations').get()!.n).toBe(1);
  });
  it('honors the persistent content/icon fence before even an empty metadata read', async () => {
    const f = engine(); f.holdContent();
    await expect(f.memory.command({ action: 'readNotes', input: {} })).rejects.toThrow('Uncertain content');
    await expect(f.memory.command({ action: 'createNotes', input: { scopeId: 'common', text: 'No' } })).rejects.toThrow('Uncertain content');
    expect(f.db.prepare('SELECT count(*) AS n FROM dev_memory_operations').get()!.n).toBe(0);
  });
});

describe('actual local dev HTTP admission to the private metadata actor', () => {
  it('requires WRITE or the one-use cookie, rejects READ plus cookie fallback and supports self revocation', async () => {
    const f = actorFixture(); const url = f.origin + '/__mosetta__/project-memory';
    const body = JSON.stringify({ action: 'createNotes', input: { scopeId: 'common', text: 'Local' } });
    const send = (headers: HeadersInit = {}) => worker.fetch(new Request(url, { method: 'POST', body, headers: { 'content-type': 'application/json', origin: f.origin, ...headers } }), f.env);
    expect((await send({ 'x-mosetta-identity': '{"kind":"session","may":["*"]}', 'x-mosetta-project-access': '{"projectId":"dev"}' })).status).toBe(403);
    const login = await worker.fetch(new Request(f.origin + '/__mosetta__/dev/session?key=' + f.env.DEV_CONTENT_BOOTSTRAP), f.env);
    expect(login.status).toBe(303); const cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect((await send({ cookie, origin: 'https://other.invalid' })).status).toBe(403);
    const signedRead = await signRequest({ method: 'POST', url, body, credentials: f.read });
    expect((await send({ ...signedRead, cookie })).status).toBe(403);
    const signedWrite = await signRequest({ method: 'POST', url, body, credentials: f.write });
    expect(await (await send({ ...signedWrite })).json()).toMatchObject({ ok: true });
    const readBody = JSON.stringify({ action: 'readNotes', input: {} });
    expect(await (await worker.fetch(new Request(url, { method: 'POST', body: readBody, headers: { cookie, origin: f.origin, 'content-type': 'application/json' } }), f.env)).json()).toMatchObject({ notes: { text: 'Local' } });
    expect((await worker.fetch(new Request(f.origin + '/__mosetta__/dev/session/revoke', { method: 'POST', headers: { cookie, origin: f.origin, 'content-type': 'application/json' } }), f.env)).status).toBe(200);
    expect((await worker.fetch(new Request(url, { method: 'POST', body: readBody, headers: { cookie, origin: f.origin, 'content-type': 'application/json' } }), f.env)).status).toBe(403);
  });
  it('rejects expired/synthetic private principals and checks metadata unknown state in content reads', async () => {
    const f = actorFixture(); const principal = await f.actor.context(null, true); if (!principal) throw new Error('No fixture writer');
    const ask = { action: 'readNotes', input: {} } as const;
    expect((await f.actor.projectMemory({ ...principal, expiresAtMs: 0 }, ask)).status).toBe(403);
    expect((await f.actor.projectMemory({ ...principal, session: 'managed-read' }, ask)).status).toBe(403);
    f.db.prepare('UPDATE dev_memory_state SET active=?').run('unknown-plan');
    await expect(f.actor.target('pages', 'hidden')).rejects.toMatchObject({ status: 503 });
    await expect(f.actor.readManaged('pages/hidden/page.json', null)).rejects.toMatchObject({ status: 503 });
  });
});
