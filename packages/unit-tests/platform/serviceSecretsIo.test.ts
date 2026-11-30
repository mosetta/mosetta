import { afterEach, describe, expect, it } from 'vitest';
import { aesGcmSealer, ProjectSecrets, SqlSecrets, HOST_HELD_SCOPE } from '../../server/src/secrets/index';
import { GuardedServiceSecrets } from '../../services/src/services';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';

afterEach(cleanupProjectIo);
async function setup() {
  const f = await projectIoFixture(10000, 'program', 'services.manage');
  const handle = await f.engine.open(f.operation), actual = aesGcmSealer(() => Promise.resolve(btoa('s'.repeat(32))));
  let afterSeal: (() => void) | undefined;
  const base = new ProjectSecrets(new SqlSecrets(f.sql), { seal: async (plain, place) => {
    const result = await actual.seal(plain, place); afterSeal?.(); return result;
  }, open: (sealed, place) => actual.open(sealed, place) });
  const guarded = base.withStore((underlying) => new GuardedServiceSecrets({ db: f.sql, underlying, operation: f.operation, executor: f.engine, handle }));
  return { ...f, guarded, base, afterSeal: (callback: () => void) => {
    afterSeal = callback;
  } };
}
describe('services sealed primary writes after asynchronous preparation', () => {
  it('keeps a normal sealed connection private and commits with the same primary authority claim', async () => {
    const f = await setup(); await f.guarded.hold(f.projectId, 'SERVICE_ASSISTANT', 'synthetic-connection-key', 'Verified');
    expect(await f.base.held(f.projectId, 'SERVICE_ASSISTANT')).toBe('synthetic-connection-key');
    const stored = JSON.stringify(f.db.prepare('SELECT * FROM project_secrets').all());
    expect(stored).not.toContain('synthetic-connection-key'); expect(stored).not.toContain(f.tokens.accessToken);
    expect(f.db.prepare('SELECT state FROM project_io_steps').get()!.state).toBe('confirmed');
  });
  it.each(['grant', 'pass'] as const)('does not persist a connection when %s is invalidated during real AES sealing', async (change) => {
    const f = await setup(); f.afterSeal(() => {
      if (change === 'grant') f.db.prepare('UPDATE identity_grants SET revoked_at=1 WHERE session_id=?').run(f.tokens.sessionId);
      else f.advance(600000);
    });
    await expect(f.guarded.hold(f.projectId, 'SERVICE_ASSISTANT', 'secret', 'Verified')).rejects.toMatchObject({ status: 401 });
    expect(f.db.prepare('SELECT * FROM project_secrets').all()).toHaveLength(0);
  });
  it('obtains a new decision after slow publisher/encryption preparation without renewing the pass', async () => {
    const f = await setup(); f.afterSeal(() => f.advance(11000));
    await f.guarded.hold(f.projectId, 'SERVICE_ASSISTANT', 'secret', 'Verified');
    expect(f.db.prepare('SELECT * FROM project_secrets').all()).toHaveLength(1);
  });
  it('rejects an intervening connection change with a real SQL CAS instead of deleting/replacing it', async () => {
    const f = await setup(); await f.base.hold(f.projectId, 'SERVICE_ASSISTANT', 'first', 'Verified');
    expect(await f.guarded.held(f.projectId, 'SERVICE_ASSISTANT')).toBe('first');
    await f.base.hold(f.projectId, 'SERVICE_ASSISTANT', 'concurrent', 'Verified');
    await expect(f.guarded.hold(f.projectId, 'SERVICE_ASSISTANT', 'stale', 'Verified')).rejects.toMatchObject({ status: 503 });
    expect(await f.base.held(f.projectId, 'SERVICE_ASSISTANT')).toBe('concurrent');
  });
  it('cannot write ordinary module secrets through this private service adapter', async () => {
    const f = await setup();
    await expect(f.guarded.set(f.projectId, { scope: '/', name: 'API_KEY', value: 'unrelated', secret: true }, null)).rejects.toMatchObject({ status: 403 });
    expect(f.db.prepare('SELECT * FROM project_secrets WHERE scope<>?').all(HOST_HELD_SCOPE)).toHaveLength(0);
  });
});
