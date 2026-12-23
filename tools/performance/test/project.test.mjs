import assert from 'node:assert/strict';
import test from 'node:test';
import { CleanupTracker, StageClient } from '../../db-stress/lib/stageClient.mjs';
import { createProject } from '../fixtures/project.mjs';

function mockStage(t) {
  const mock = (name, fn) => t.mock.method(StageClient.prototype, name, fn);
  const state = {
    owner: 'owner',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    retireAttempts: 0,
    requests: [],
    projects: [],
    cleanup: new CleanupTracker(),
    html: '<script id="pageContent">{"id":"workbench","reference":"@mosetta/editor@1.2.3/page"}</script>',
    pages: [{ name: 'catalog' }],
  };
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const { pathname, origin } = new URL(input);
    state.requests.push({ pathname, origin, init });
    switch (pathname) {
      case '/e2e/pool/acquire':
        return Response.json({ lease: 'a'.repeat(64), expiresAt: Date.now() + 60_000 });
      case '/e2e/pool/release':
        return Response.json({ ok: true });
      case '/e2e/sign-in':
        return Response.json({ ok: true, personId: state.owner, expiresAt: state.expiresAt });
      case '/projects/editor/index.json':
      case '/projects/platform/index.json':
        return Response.json({ palettes: { '@mosetta/editor': { latest: '1.2.3' } } });
      case '/workbench':
        return new Response(state.html);
      case '/api/server-action/@mosetta/editor@1.2.3/content/server/listPages':
        return Response.json({ pages: state.pages }, { headers: { 'server-timing': 'render;dur=8' } });
      default:
        throw new Error('Unexpected request');
    }
  });
  mock('establishSession', async () => {});
  mock('discoverCabinetModule', async () => {});
  mock('myAccount', async () => ({ id: state.account ?? 'owner', owned: state.projects.length, limit: 1, projects: state.projects }));
  mock('createSite', async subdomain => {
    const project = { id: 'temporary', subdomain, status: 'active' };
    state.projects.push(project);
    if (state.lostResponse) throw new Error('Request timed out');
    return project;
  });
  // Simulate a revocation failure to check that the other resources still get cleaned up.
  mock('mintProgramToken', async () => 'token');
  mock('revokeProgramToken', async () => false);
  mock('retireSite', async (id, name) => {
    state.retireAttempts++;
    if (state.retry && state.retireAttempts === 1) {
      if (state.replaced) state.projects = [{ ...state.projects[0], id: 'replacement' }];
      throw new Error('Transient failure');
    }
    state.projects = state.projects.filter(p => p.id !== id || p.subdomain !== name);
  });
  mock('waitForSiteRetired', async () => ({ retired: true, status: 404 }));
  state.start = (marker = 'A') => createProject({ cleanup: state.cleanup, marker, secret: 'example' });
  return state;
}

test('leased owner requests only its own Workbench and validates application results', async t => {
  const stage = mockStage(t);
  const { workbench, list, origin, client } = await stage.start();
  assert.match(origin, /^https:\/\/stress-perf-a-[a-f0-9]+\.mosetta\.link$/);
  assert.deepEqual(JSON.parse(stage.requests[1].init.body), { lease: 'a'.repeat(64), role: 'owner' });
  assert.equal((await workbench()).ok, true);
  const { httpMs, ...answer } = await list();
  assert.equal(httpMs.length, 1);
  assert(Number.isFinite(httpMs[0]) && httpMs[0] >= 0);
  assert.deepEqual(answer, { ok: true, status: 200, workerBusy: false, serverTiming: 'render;dur=8' });
  assert.equal(stage.requests.at(-1).origin, origin);
  stage.html = '<html>Login</html>';
  stage.pages = [];
  assert.equal((await workbench()).ok, false);
  assert.equal((await list()).ok, false);
  stage.pages = [{ name: 'catalog' }, { name: 'catalog' }];
  assert.equal((await list()).ok, false);

  const before = stage.requests.length;
  for (const host of ['https://other.mosetta.link', 'https://auth.mosetta.dev', 'http://api.mosetta.link', origin + ':8000']) {
    assert.equal((await client.request(host)).status, 0);
  }
  assert.equal(stage.requests.length, before);
  await client.request(origin + '/workbench', { redirect: 'follow' });
  assert.equal(stage.requests.at(-1).init.redirect, 'manual');

  const cleanup = await stage.cleanup.runAll();
  assert.deepEqual(cleanup.map(step => step.ok), [false, true, true]);
  assert.match(cleanup[0].error, /revocation failed/);
  assert.equal(stage.projects.length, 0);
  assert.equal(stage.requests.at(-1).pathname, '/e2e/pool/release');
});

test('a lost creation reply still cleans up the exact project and releases the pair', async t => {
  const stage = mockStage(t);
  stage.lostResponse = true;
  await assert.rejects(stage.start(), /timed out/);
  assert.equal(stage.projects.length, 1);
  assert.deepEqual((await stage.cleanup.runAll()).map(step => step.ok), [true, true]);
  assert.equal(stage.projects.length, 0);
  assert.equal(stage.requests.at(-1).pathname, '/e2e/pool/release');
});

test('ten independent project markers have distinct origins and carry the session deadline', async t => {
  const stage = mockStage(t);
  for (const invalid of ['a', 'K', 'AB', 'A\n', ['A'], null]) {
    await assert.rejects(stage.start(invalid), /marker/);
  }
  assert.equal(stage.requests.length, 0);
  const origins = new Set();
  for (const marker of 'ABCDEFGHIJ') {
    const project = await stage.start(marker);
    assert.equal(project.sessionExpiresAt, stage.expiresAt * 1000);
    assert.ok(project.origin.startsWith('https://stress-perf-' + marker.toLowerCase() + '-'));
    origins.add(project.origin);
    await stage.cleanup.runAll();
    assert.equal(stage.projects.length, 0);
  }
  assert.equal(origins.size, 10);
  assert.equal(stage.requests.filter(r => r.pathname === '/e2e/pool/release').length, 10);
});

test('rejects expired or mismatched identities before creation and releases the leases', async t => {
  const stage = mockStage(t);
  stage.owner = 'someone-else';
  await assert.rejects(stage.start('J'), /pooled owner/);
  stage.owner = 'owner';
  stage.expiresAt = Math.floor(Date.now() / 1000) - 1;
  await assert.rejects(stage.start('H'), /session/);
  assert.equal(stage.projects.length, 0);
  assert.deepEqual((await stage.cleanup.runAll()).map(task => task.ok), [true, true]);
});

test('refreshes the same lease on a transient removal error before release', async t => {
  const stage = mockStage(t);
  stage.retry = true;
  await stage.start('J');
  const results = await stage.cleanup.runAll();
  assert.deepEqual(results.map(item => item.ok), [false, true, true]);
  assert.equal(stage.retireAttempts, 2);
  assert.equal(stage.projects.length, 0);
  const logins = stage.requests.filter(r => r.pathname === '/e2e/sign-in');
  assert.equal(logins.length, 2);
  assert.equal(logins[0].init.body, logins[1].init.body);
  assert.equal(stage.requests.at(-1).pathname, '/e2e/pool/release');
});

for (const changed of ['project', 'owner']) {
  test('never retires a replacement ' + changed + ' during cleanup', async t => {
    const stage = mockStage(t);
    await stage.start();
    if (changed === 'owner') stage.account = 'another';
    else stage.projects = [{ ...stage.projects[0], id: 'another' }];
    const results = await stage.cleanup.runAll();
    assert.deepEqual(results.map(step => step.ok), [false, false, true]);
    assert.equal(stage.retireAttempts, 0);
    assert.equal(stage.projects.length, 1);
  });
}

test('pins the recovered project id across a lost create and a failed first removal', async t => {
  const stage = mockStage(t);
  stage.lostResponse = stage.retry = stage.replaced = true;
  await assert.rejects(stage.start(), /timed out/);
  const results = await stage.cleanup.runAll();
  assert.deepEqual(results.map(step => step.ok), [false, true]);
  assert.equal(stage.retireAttempts, 1);
  assert.equal(stage.projects[0].id, 'replacement');
});
