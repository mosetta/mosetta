import assert from 'node:assert/strict';
import test from 'node:test';
import { cabinetProjectsActionUrl, checkCreatedSite, LatencyProfiler, waitForRetiredSite } from './apiSmoke.mjs';

test('Cabinet action URLs keep canonical separators and support legacy module IDs at the configured origin', () => {
  const origin = 'https://platform.example';
  const canonical = '@mosetta/platform@0.0.46/projects/server';
  const legacy = '_cabinet-projects-server-0_0_46';
  assert.equal(cabinetProjectsActionUrl(origin, canonical, 'myAccount'), `${origin}/api/server-action/${canonical}/myAccount`);
  assert.equal(cabinetProjectsActionUrl(origin, legacy, 'removeSite'), `${origin}/api/server-action/${legacy}/removeSite`);
  assert.throws(() => cabinetProjectsActionUrl(origin, encodeURIComponent(canonical), 'myAccount'), /Invalid Cabinet projects server-action module/);
  assert.throws(() => cabinetProjectsActionUrl(origin, canonical + '\n', 'myAccount'), /Invalid Cabinet projects server-action module/);
  assert.throws(() => cabinetProjectsActionUrl(origin, '//other.example/projects/server', 'myAccount'), /Invalid Cabinet projects server-action module/);
  assert.throws(() => cabinetProjectsActionUrl(origin, canonical, '../other'), /Invalid Cabinet projects action/);
  assert.throws(() => cabinetProjectsActionUrl('https://platform.example@other.example', canonical, 'myAccount'), /fixed HTTP\(S\) origin/);
});

test('creation returns the same active site that the owner can see in Cabinet', () => {
  const check = (projects) => checkCreatedSite({ ok: true, account: { projects } }, 'site-id', 'my-site');
  const site = { id: 'site-id', subdomain: 'my-site', status: 'active' };
  check([site]);
  for (const projects of [[], [{ ...site, id: 'other' }], [{ ...site, status: 'provisioning' }], [{ ...site, subdomain: 'other' }]]) {
    assert.throws(() => check(projects), /missing or inactive/);
  }
});

test('Cabinet error envelopes count as failed calls and retain safe correlation fields', async (t) => {
  const requestId = 'c0cc5c7f-61df-4c3a-a500-04407006a450';
  const profiler = new LatencyProfiler();
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(
    { ok: false, code: 'IDENTITY_UNAVAILABLE', message: 'detail for internal use' },
    { headers: { 'cf-ray': 'fixture-ray' } },
  )));
  await assert.rejects(profiler.cabinetAction('cabinet.createSite', 'https://platform.example/createSite', { expectedStatus: 200, requestId }), /IDENTITY_UNAVAILABLE/);
  const report = profiler.summary('fixture', false);
  assert.equal(report.failedCount, 1);
  const [record] = report.records;
  assert.equal(record.ok, false);
  assert.equal(record.status, 200);
  assert.equal(record.cfRay, 'fixture-ray');
  assert.equal(record.requestId, requestId);
  assert.equal(record.applicationCode, 'IDENTITY_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(report), /detail for internal use/);
});

test('Cabinet success keeps the response payload and a successful timing record', async (t) => {
  const profiler = new LatencyProfiler();
  const account = { ok: true, account: { owned: 0, limit: 1 } };
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(account)));
  assert.deepEqual(await profiler.cabinetAction('cabinet.myAccount', 'https://platform.example/myAccount', { expectedStatus: 200 }), account);
  assert.equal(profiler.summary('fixture', true).failedCount, 0);
});

const retiredSite = 'https://canary.example';

function probeClock() {
  let elapsed = 0;
  return { timeoutMs: 3_000, now: () => elapsed, wait: async (ms) => { elapsed += ms; } };
}

test('retirement verification waits for a cached HTTP 200 to become 404', async (t) => {
  const profiler = new LatencyProfiler();
  const statuses = [200, 404];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${retiredSite}/`);
    assert.equal(options.method, 'GET');
    return new Response(null, { status: statuses.shift() });
  });
  await waitForRetiredSite(profiler, retiredSite, probeClock());
  assert.deepEqual(profiler.records.map(({ status, ok }) => ({ status, ok })), [{ status: 200, ok: true }, { status: 404, ok: true }]);
});

for (const status of [302, 503]) {
  test(`retirement verification fails immediately on unexpected HTTP ${status}`, async (t) => {
    const profiler = new LatencyProfiler();
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status, headers: { 'cf-ray': 'fixture-error' } }));
    await assert.rejects(waitForRetiredSite(profiler, retiredSite, probeClock()), new RegExp(`HTTP ${status}.*fixture-error`));
    assert.equal(profiler.records.length, 1);
    assert.equal(profiler.records[0].ok, false);
  });
}

test('retirement verification fails if the site remains HTTP 200 at its deadline', async (t) => {
  const profiler = new LatencyProfiler();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200, headers: { 'cf-ray': 'fixture-stale' } }));
  await assert.rejects(waitForRetiredSite(profiler, retiredSite, probeClock()), /still returned HTTP 200 after 3000ms.*fixture-stale/);
  assert.deepEqual(profiler.records.map(({ status }) => status), [200, 200, 200]);
});
