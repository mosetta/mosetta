import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { GuardedServiceInstallations, SERVICE_IO_INTERNAL_MIGRATIONS } from '../../services/src/services';
import { d1Like } from '../tenancy/sqlite';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';
import type { IInstallation } from '../../services/src/protocolEntry';
const internal: DatabaseSync[] = [];
afterEach(() => {
  for (const db of internal.splice(0)) {
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok'); db.close();
  } cleanupProjectIo();
});
const installation: IInstallation = { id: 'ins_synthetic', keyHash: 'a'.repeat(64), consumer: 'https://consumer.test', brand: 'assistant', version: '1.0.0', grant: ['@code'], person: null, status: 'active', createdAt: 'now' };
async function setup() {
  const f = await projectIoFixture(10000, 'program', 'services.manage'), db = new DatabaseSync(':memory:'); internal.push(db);
  for (const step of SERVICE_IO_INTERNAL_MIGRATIONS) db.exec(step.sql);
  db.function('strftime', { varargs: true }, (format) => format === '%s' ? String(Math.floor(f.now() / 1000)) : format === '%f' ? new Date(f.now()).getUTCSeconds().toString().padStart(2, '0') + '.' + (f.now() % 1000).toString().padStart(3, '0') : null);
  const handle = await f.engine.open(f.operation), sql = d1Like(db);
  const repository = new GuardedServiceInstallations(sql, { step: (digest, send) => f.engine.step(handle, crypto.randomUUID(), digest, async (checkpoint, deadlineMs) => {
    const value = await send({ checkpoint, deadlineMs }); return { confirmed: true, status: 204, value };
  }) });
  return { ...f, internal: db, internalSql: sql, repository };
}
describe('private services INTERNAL primitives', () => {
  it('creates and changes an installation with a distinct fresh primary step for each commit', async () => {
    const f = await setup(); await f.repository.create(installation); await f.repository.setStatus(installation.id, 'revoked');
    expect((await f.repository.byId(installation.id))!.status).toBe('revoked');
    expect(f.internal.prepare('SELECT * FROM root_service_io_receipts').all()).toHaveLength(2);
    expect(f.db.prepare('SELECT * FROM project_io_steps').all()).toHaveLength(2);
    expect(f.db.prepare('SELECT name FROM sqlite_schema WHERE name=\'mosetta_installations\'').all()).toHaveLength(0);
    expect(JSON.stringify(f.internal.prepare('SELECT * FROM root_service_io_receipts').all())).not.toContain(f.tokens.accessToken);
  });
  it('refuses a revoked original family after publisher/list awaits and before any INTERNAL write', async () => {
    const f = await setup(); await f.repository.create(installation); await f.repository.byId(installation.id);
    f.db.prepare('UPDATE identity_grants SET revoked_at=1 WHERE session_id=?').run(f.tokens.sessionId);
    await expect(f.repository.setStatus(installation.id, 'revoked')).rejects.toMatchObject({ status: 401 });
    expect(f.internal.prepare('SELECT status FROM mosetta_installations').get()!.status).toBe('active');
  });
  it('checks the INTERNAL SQL clock after its own queue delay and rolls back receipt plus mutation', async () => {
    const f = await setup(), batch = f.internalSql.batch;
    f.internalSql.batch = (statements) => {
      f.advance(11000); return batch(statements);
    };
    await expect(f.repository.create(installation)).rejects.toMatchObject({ status: 503 });
    expect(f.internal.prepare('SELECT * FROM mosetta_installations').all()).toHaveLength(0);
    expect(f.internal.prepare('SELECT * FROM root_service_io_receipts').all()).toHaveLength(0);
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()!.state).toBe('uncertain');
  });
  it('uses status and key-hash CAS to preserve an intervening technical revoke', async () => {
    const f = await setup(); await f.repository.create(installation); await f.repository.byId(installation.id);
    f.internal.prepare('UPDATE mosetta_installations SET status=\'removed\' WHERE id=?').run(installation.id);
    await expect(f.repository.setStatus(installation.id, 'revoked')).rejects.toMatchObject({ status: 503 });
    expect(f.internal.prepare('SELECT status FROM mosetta_installations').get()!.status).toBe('removed');
  });
  it('keeps an unknown committed INTERNAL response consumed and does not rerun it', async () => {
    const f = await setup(), batch = f.internalSql.batch; let writes = 0;
    f.internalSql.batch = async (statements) => {
      const result = await batch(statements); writes++; if (result.length) throw new Error('Committed reply lost'); return result;
    };
    await expect(f.repository.create(installation)).rejects.toMatchObject({ status: 503 });
    await expect(f.repository.create(installation)).rejects.toMatchObject({ status: 401 });
    expect(writes).toBe(1); expect(f.internal.prepare('SELECT * FROM mosetta_installations').all()).toHaveLength(1);
  });
});
