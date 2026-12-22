import assert from 'node:assert/strict';
import test from 'node:test';
import { CleanupTracker, StageClient } from '../../db-stress/lib/stageClient.mjs';
import { createProject } from '../fixtures/project.mjs';

function mockStage(t) {
  const mock = (name, fn) => t.mock.method(StageClient.prototype, name, fn);
  const state = {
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
      case '/e2e/sign-in':
        return Response.json({ ok: true });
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
  mock('myAccount', async () => ({ owned: state.projects.length, limit: 1, projects: state.projects }));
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
    state.projects = state.projects.filter(p => p.id !== id || p.subdomain !== name);
  });
  mock('waitForSiteRetired', async () => ({ retired: true, status: 404 }));
  state.start = () => createProject({ cleanup: state.cleanup, marker: 'A', secret: 'example' });
  return state;
}

test('leased owner requests only its own Workbench and validates application results', async t => {
  const stage = mockStage(t);
  const { workbench, list, origin, client } = await stage.start();
  assert.match(origin, /^https:\/\/stress-perf-a-[a-f0-9]+\.mosetta\.link$/);
  assert.deepEqual(JSON.parse(stage.requests[1].init.body), { lease: 'a'.repeat(64), role: 'owner' });
  assert.equal((await workbench()).ok, true);
  assert.deepEqual(await list(), { ok: true, status: 200, workerBusy: false, serverTiming: 'render;dur=8' });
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
