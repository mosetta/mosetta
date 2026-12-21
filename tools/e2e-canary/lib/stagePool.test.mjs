import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCanaryEnv, requireAccount } from './env.mjs';
import { stagePool } from './stagePool.mjs';

const token = 'a'.repeat(64);
const settings = {
  MOSETTA_E2E_POOL: '1',
  MOSETTA_E2E_LEASE: token,
  E2E_TARGET: 'stage-vps',
  E2E_SIGN_IN_SECRET: 'test-secret',
};

test('pool commands are stage-only, authenticated, and never follow redirects', async () => {
  for (const target of ['prod', 'stage', 'local', 'https://auth.mosetta.dev', 'constructor', undefined]) {
    assert.throws(() => stagePool(target, 'test-secret'), /Expected stage/);
  }
  assert.throws(() => stagePool('stage-vps', ''), /requires E2E_SIGN_IN_SECRET/);
  const calls = [];
  const counts = { available: 30, active: 0, created: 5, removed: 5 };
  for (const [target, origin] of [['stage-vps', 'https://auth.mosetta.link'], ['stage-cf', 'https://auth.mosetta.dev']]) {
    const pool = stagePool(target, 'test-secret', async (url, init) => {
      assert.equal(init.redirect, 'error');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.authorization, 'Bearer test-secret');
      assert.equal(init.headers['content-type'], 'application/json');
      assert.ok(init.signal instanceof AbortSignal);
      calls.push([url, JSON.parse(init.body)]);
      return Response.json({ ...counts, lease: token, expiresAt: Date.now() + 60_000, ok: true });
    });
    const lease = await pool.acquire();
    await pool.release(lease);
    assert.deepEqual(await pool.rotate(), counts);
    assert.deepEqual(calls.splice(0), [
      [origin + '/e2e/pool/acquire', {}],
      [origin + '/e2e/pool/release', { lease: token }],
      [origin + '/e2e/pool/rotate', {}],
    ]);
  }
});

test('rejects invalid replies and hides response contents and transport errors', async () => {
  const mock = (body, status = 200) => stagePool('stage-cf', 'test-secret', async () => Response.json(body, { status }));
  await assert.rejects(mock({ lease: token, expiresAt: Date.now() - 1 }).acquire(), /Invalid stage account lease/);
  await assert.rejects(mock({ ok: false }).release(token), /release was not confirmed/);
  await assert.rejects(mock({ active: -1 }).rotate(), /Invalid stage pool counts/);
  await assert.rejects(mock({ echo: token }, 409).acquire(), { message: 'No stage account pair available (HTTP 409)' });
  await assert.rejects(mock({ echo: token }, 403).release(token), { message: 'Stage pool release failed (HTTP 403)' });
  const offline = stagePool('stage-vps', 'test-secret', async () => { throw new Error('test-secret'); });
  await assert.rejects(offline.rotate(), { message: 'Stage pool rotate request failed' });
});

test('both roles use their assigned pair, including when saved credentials exist', () => {
  const env = loadCanaryEnv({
    ...settings,
    E2E_OWNER_STORAGE_B64: 'invalid',
    E2E_OWNER_EMAIL: 'different@example.test',
    E2E_EDITOR_PASSWORD: 'password',
    E2E_EDITOR_STORAGE_B64: 'invalid',
  });
  assert.equal(env.pooled, true);
  assert.ok(!JSON.stringify(env).includes(token));
  for (const role of ['owner', 'editor']) {
    const account = requireAccount(env[role], role);
    assert.equal(account.storageState, null);
    assert.equal(account.password, undefined);
    assert.equal(account.email, undefined);
    assert.deepEqual(env.signInBody(account), { lease: token, role });
  }
});

test('a missing lease or invalid stage cannot select legacy shared credentials', () => {
  for (const override of [
    { E2E_TARGET: 'prod' }, { E2E_TARGET: 'local' }, { E2E_SIGN_IN_SECRET: '' },
    { MOSETTA_E2E_LEASE: '' }, { MOSETTA_E2E_POOL: '0' },
  ]) assert.throws(() => loadCanaryEnv({ ...settings, ...override }), /lease/);
  assert.throws(() => loadCanaryEnv({ ...settings, MOSETTA_E2E_POOL: 'true' }), /MOSETTA_E2E_POOL/);
  const env = loadCanaryEnv({ E2E_TARGET: 'stage-cf', E2E_SIGN_IN_SECRET: 'test-secret' });
  assert.equal(env.pooled, false);
  assert.deepEqual(env.signInBody(env.owner), { email: 'testowner@mosetta.dev' });
});
