import { afterEach, describe, expect, it } from 'vitest';
import { SqlProjectIo } from '../../tenancy/src/projectIo/sqlProjectIo';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';

afterEach(cleanupProjectIo);
const hash = 'e'.repeat(64);
describe('project I/O primary authority and one-use steps', () => {
  it('uses a new post-build decision after more than the original positive TTL without changing the pass', async () => {
    const f = await projectIoFixture(); f.advance(11000);
    expect(f.now()).toBeGreaterThan(f.initial.decisionDeadlineMs);
    const handle = await f.engine.open(f.operation); let sent = 0;
    expect(await f.engine.step(handle, 'artifact', hash, (checkpoint) => {
      checkpoint(); sent++; return Promise.resolve({ confirmed: true, status: 200, value: 'ok' });
    })).toBe('ok');
    expect(sent).toBe(1); await f.engine.finish(handle);
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()!.state).toBe('completed');
  });
  it.each(['session', 'grant', 'revision', 'project', 'catalogue'] as const)('rechecks %s in the SQL claim after the fresh read', async (change) => {
    const f = await projectIoFixture(), handle = await f.engine.open(f.operation); let sent = 0;
    f.hook(() => {
      if (change === 'session') f.db.prepare('UPDATE identity_sessions SET revoked_at = 1 WHERE id = ?').run(f.tokens.sessionId);
      if (change === 'grant') f.db.prepare('UPDATE identity_grants SET revoked_at = 1 WHERE session_id = ?').run(f.tokens.sessionId);
      if (change === 'revision') f.db.prepare('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = ?').run(f.projectId);
      if (change === 'project') f.db.prepare('UPDATE projects SET status=\'deleting\' WHERE id = ?').run(f.projectId);
      if (change === 'catalogue') f.db.prepare('UPDATE project_resource_catalogues SET revision = revision + 1 WHERE project_id = ?').run(f.projectId);
    });
    await expect(f.engine.step(handle, 'artifact', hash, () => {
      sent++; return Promise.resolve({ confirmed: true, status: 200, value: true });
    })).rejects.toMatchObject({ status: 403 }); expect(sent).toBe(0);
  });
  it('does not replace the selected proof/source generation after a fresh read', async () => {
    const f = await projectIoFixture(), handle = await f.engine.open(f.operation);
    f.db.prepare('UPDATE projects SET storage_prefix = ? WHERE id = ?').run('changed/', f.projectId);
    await expect(f.engine.step(handle, 'artifact', hash, () => Promise.resolve({ confirmed: true, status: 200, value: true }))).rejects.toMatchObject({ status: 403 });
  });
  it('checks a delayed successful SQL reply before invoking the physical callback', async () => {
    const f = await projectIoFixture(); const prepare = f.sql.prepare;
    f.sql.prepare = (word) => {
      const wrap = (statement: ReturnType<typeof prepare>): ReturnType<typeof prepare> => ({ ...statement,
        bind: (...values) => wrap(statement.bind(...values)), run: async () => {
          const answer = await statement.run(); if (word.includes('INSERT INTO project_io_steps')) f.advance(11000); return answer;
        } });
      return wrap(prepare(word));
    };
    const engine = new SqlProjectIo(f.sql, f.read, f.now), handle = await engine.open(f.operation); let sent = 0;
    await expect(engine.step(handle, 'artifact', hash, () => {
      sent++; return Promise.resolve({ confirmed: true, status: 200, value: true });
    })).rejects.toMatchObject({ status: 403 }); expect(sent).toBe(0);
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()!.state).toBe('uncertain');
  });
  it('keeps unknown physical outcomes consumed and blocks another operation on that target', async () => {
    const f = await projectIoFixture(), handle = await f.engine.open(f.operation); let sent = 0;
    await expect(f.engine.step(handle, 'artifact', hash, () => {
      sent++; return Promise.reject(new Error('Lost committed physical reply'));
    })).rejects.toMatchObject({ status: 503 });
    await expect(f.engine.step(handle, 'artifact', hash, () => {
      sent++; return Promise.resolve({ confirmed: true, status: 200, value: true });
    })).rejects.toMatchObject({ status: 401 }); expect(sent).toBe(1);
    await expect(f.engine.open({ ...f.operation, id: crypto.randomUUID(), nonce: crypto.randomUUID() })).rejects.toMatchObject({ status: 403 });
  });
  it('rejects copied/foreign handles and never persists raw access or refresh values', async () => {
    const f = await projectIoFixture(); await f.engine.open(f.operation);
    await expect(f.engine.step({}, 'artifact', hash, () => Promise.resolve({ confirmed: true, status: 200, value: true }))).rejects.toMatchObject({ status: 401 });
    const stored = JSON.stringify(f.db.prepare('SELECT * FROM project_io_operations').all());
    expect(stored).not.toContain(f.tokens.accessToken); expect(stored).not.toContain(f.tokens.refreshToken);
  });
  it('keeps TTL-zero fresh per primitive and stops at the original pass end', async () => {
    const f = await projectIoFixture(0), handle = await f.engine.open(f.operation);
    await f.engine.step(handle, 'first', hash, (checkpoint) => {
      checkpoint(); return Promise.resolve({ confirmed: true, status: 200, value: true });
    });
    f.advance(1000);
    await f.engine.step(handle, 'second', hash, (checkpoint) => {
      checkpoint(); return Promise.resolve({ confirmed: true, status: 200, value: true });
    });
    f.advance(600000);
    await expect(f.engine.step(handle, 'third', hash, () => Promise.resolve({ confirmed: true, status: 200, value: true }))).rejects.toMatchObject({ status: 401 });
  });
});

it('rejects private capability substitution and a persisted claimed step after both replies are unknown', async () => {
  const f = await projectIoFixture(), prepare = f.sql.prepare, batch = f.sql.batch;
  const handle = await f.engine.open(f.operation);
  await expect(f.engine.resume({ ...f.operation, capability: 'z'.repeat(43) })).rejects.toMatchObject({ status: 401 });
  f.sql.prepare = (word) => {
    const wrap = (statement: ReturnType<typeof prepare>): ReturnType<typeof prepare> => ({ ...statement, bind: (...values) => wrap(statement.bind(...values)), run: async () => {
      const answer = await statement.run(); if (word.includes('INSERT INTO project_io_steps')) throw new Error('Committed claim reply lost'); return answer;
    } }); return wrap(prepare(word));
  };
  f.sql.batch = () => Promise.reject(new Error('Uncertain update unavailable'));
  let sends = 0;
  await expect(f.engine.step(handle, 'first', hash, () => {
    sends++; return Promise.resolve({ confirmed: true, status: 200, value: true });
  })).rejects.toMatchObject({ status: 503 });
  f.sql.prepare = prepare; f.sql.batch = batch;
  const resumed = await f.engine.resume(f.operation);
  await expect(f.engine.step(resumed, 'another', hash, () => {
    sends++; return Promise.resolve({ confirmed: true, status: 200, value: true });
  })).rejects.toMatchObject({ status: 403 });
  expect(sends).toBe(0);
});

it('repeats the Source33 pin fence inside the same SQL claim after an apparently valid fresh read', async () => {
  const f = await projectIoFixture();
  const pin = 'f'.repeat(64);
  f.db.prepare('INSERT INTO root_source_deployments VALUES(?,1,1)').run('code-release');
  f.db.prepare('INSERT INTO root_source_pins VALUES(?,?,?,?,?,?,?,?,1)').run('code-release', 'platform', pin, 'code', 'modules/code/server.js', null, 'sha256-' + 'a'.repeat(43) + '=', 'https://code.test/server.js');
  const sourcePolicy = { slot: 'platform' as const, deploymentId: 'code-release', revision: Number(f.db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id = ?').get('code-release')!.revision), pinId: pin };
  f.source(sourcePolicy); const operation = { ...f.operation, sourcePolicy }, handle = await f.engine.open(operation); let sent = 0;
  f.hook(() => {
    f.db.prepare('UPDATE root_source_pins SET enabled=0 WHERE pin_id=?').run(pin);
  });
  await expect(f.engine.step(handle, 'artifact', hash, () => {
    sent++; return Promise.resolve({ confirmed: true, status: 200, value: true });
  })).rejects.toMatchObject({ status: 403 });
  expect(sent).toBe(0);
});
