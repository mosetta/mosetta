import test from 'node:test';
import assert from 'node:assert/strict';
import { discover, mixV2 } from '../runner/catalog.mjs';
import { assignMatrix, matrixCases, matrixCell, matrixRun, reason, rows } from '../runner/matrix.mjs';
import { inPairs } from '../runner/matrix-session.mjs';

test('matrix reuses the same operations across one, two and ten projects', async () => {
  const cases = matrixCases(await discover());
  assert.equal(new Set(rows.map(([id]) => id)).size, rows.length);
  for (const [id, , rates] of rows) {
    if (id !== 'mixed') assert.equal(typeof cases.get(id).execute, 'function');
    assert.ok(rates.at(-1) <= 320);
    assert.ok(rates.every((r, i) => Number.isInteger(r) && r > (rates[i - 1] ?? 0)));
  }
  for (const n of [1, 2, 10]) {
    const assign = assignMatrix(n);
    const single = Array.from({ length: 60 }, (_, i) => assign(['catalog.read'], i, 10));
    for (let i = 0; i < n; i++) assert.equal(single.filter(([p]) => p === i).length, 60 / n);
    const mix = Array.from({ length: 1200 }, (_, i) => assign(mixV2, i, 20));
    for (let i = 0; i < n; i++) {
      const site = mix.filter(([p]) => p === i).map(([, id]) => id);
      assert.equal(site.filter(id => id === 'catalog.ssr').length, n === 1 ? 15 : 30 / n);
      assert.deepEqual(site.filter(id => id !== 'catalog.ssr').slice(0, 7), mixV2);
    }
  }
});

test('controls verify bodies and never use an owner session', async () => {
  const cases = matrixCases(await discover());
  let response = { status: 404, text: 'Not found' };
  const p = { origin: 'https://example.test', client: { async request(url, init) {
    assert.equal(init.useJar, false);
    assert.equal(init.redirect, 'error');
    return response;
  } } };
  const node = cases.get('node.empty');
  assert.equal((await node.execute(p)).ok, true);
  response = { status: 404, text: 'Wrong path' };
  assert.equal((await node.execute(p)).ok, false);
  response = { status: 200, text: 'mosetta-static-v1\n'.padEnd(1024, 'x') };
  assert.equal((await cases.get('caddy.static').execute(p)).ok, true);
  assert.equal((await node.execute(p)).ok, false);
});

test('warmup refuses a repeated URL that still executes the renderer', async () => {
  const row = rows.find(([id]) => id === 'html.cache');
  const projects = [{ cached: async () => ({ status: 200, ok: false, serverTiming: 'cache;dur=0, render;dur=14' }) }];
  const cell = await matrixCell({ row, projects, nextId: () => 1 });
  assert.equal(cell.stop, 'cache hits 0 of 1');
  assert.equal(cell.steps.length, 0);
  assert.equal(reason({ dropped: 1 }), 'missed starts');
  assert.equal(reason({ summary: { errors: 1 } }), 'errors');
  assert.equal(reason({ summary: { p95: 2500 } }), 'latency guard');
  await assert.rejects(matrixRun({ projects }), /incomplete/);
});

test('paired setup settles both pending cleanups before unwinding', async () => {
  const seen = [];
  await assert.rejects(inPairs([1, 2, 3], async i => {
    if (i === 1) throw new Error('setup');
    await new Promise(resolve => setImmediate(resolve));
    seen.push(i);
  }), /setup/);
  assert.deepEqual(seen, [2]);
});

test('only a wide gap to confirmed worker saturation gets a midpoint', async () => {
  const { midpoint } = await import('../runner/matrix.mjs');
  const clean = target => ({ name: 'ramp-' + target, target, complete: true, summary: { errors: 0 } });
  const busy = target => ({ ...clean(target), complete: false, summary: { errors: 1, workerBusy: 1 } });
  const cell = { stop: 'repeated failures', steps: [clean(5), clean(15), busy(30), clean(15)] };
  assert.equal(midpoint(cell), 22);
  assert.equal(midpoint({ ...cell, stop: 'rate limited' }), null);
  assert.equal(midpoint({ ...cell, steps: [...cell.steps, busy(15)] }), null);
  assert.equal(midpoint({ ...cell, steps: [clean(15), busy(20)] }), null);
  assert.equal(midpoint({ ...cell, steps: [...cell.steps, { ...clean(22), name: 'mid-22' }] }), null);
  assert.equal(midpoint({ ...cell, steps: [clean(320)] }), null);
});

test('a focused matrix rerun selects only known rows in canonical order', async () => {
  const { selectedRows } = await import('../runner/matrix.mjs');
  assert.equal(selectedRows(), rows);
  assert.deepEqual(selectedRows('mixed,html.simple,catalog.order').map(([id]) => id), ['html.simple', 'catalog.order', 'mixed']);
  for (const input of ['mixed,mixed', 'unknown', '', 'mixed,', 'mixed, sql.point']) {
    assert.throws(() => selectedRows(input), /Unknown or duplicate/);
  }
});

test('a separate Cloudflare canary cannot overlap a VPS run unless the VPS steps were skipped', async () => {
  const { skippedVps } = await import('../runner/window.mjs');
  const steps = [
    { name: 'Skip non-selected stage', conclusion: 'success' },
    { name: 'Record the code the stage serves', conclusion: 'skipped' },
    { name: 'Run stage E2E suites (stage-vps)', conclusion: 'skipped' },
  ];
  const job = { name: 'Stage E2E (stage-vps)', status: 'completed', conclusion: 'success', steps };
  const testJob = jobs => skippedVps({ jobs, event: 'workflow_dispatch' });
  assert.ok(testJob([job]));
  assert.equal(skippedVps({ jobs: [job], event: 'workflow_run' }), false);
  for (const jobs of [[], [job, job], [{ ...job, status: 'in_progress' }], [{ ...job, conclusion: 'failure' }],
    [{ ...job, steps: [] }], [{ ...job, steps: steps.map(s => ({ ...s, conclusion: 'success' })) }]]) {
    assert.equal(testJob(jobs), false);
  }
});

test('Rust controls validate public ingress and the deployed editor catalog, independently of Caddy', async () => {
  const { selectedRows } = await import('../runner/matrix.mjs');
  const cases = matrixCases(await discover(), 'mosetta-rt');
  const native = selectedRows(undefined, 'mosetta-rt').map(([id]) => id);
  assert.deepEqual(native, ['rt.static', 'rt.perimeter', ...rows.slice(2).map(([id]) => id)]);
  assert.throws(() => selectedRows('caddy.static', 'mosetta-rt'));
  assert.throws(() => selectedRows('rt.static', 'edge-runtime'));
  assert.equal(cases.has('node.empty'), false);
  const catalogUrl = 'https://code.mosetta.link/projects/editor/index.json';
  const origin = 'https://example.test';
  let reply;
  let target;
  const p = { editorVersion: '0.0.64', catalogUrl, origin, client: { request(url, init) {
    assert.equal(init.useJar, false);
    assert.equal(init.redirect, 'error');
    assert.equal(url, target);
    return reply;
  } } };
  target = catalogUrl;
  const catalog = cases.get('rt.static');
  reply = { status: 200, text: JSON.stringify({ palettes: { '@mosetta/editor': { latest: '0.0.64' } } }) };
  assert.equal((await catalog.execute(p)).ok, true);
  p.editorVersion = '0.0.65';
  assert.equal((await catalog.execute(p)).ok, false);
  reply = { status: 429, text: 'Too Many Requests' };
  assert.equal((await catalog.execute(p)).ok, false);
  target = origin + '/__mosetta_vps_cap__';
  const perimeter = cases.get('rt.perimeter');
  reply = { status: 403, text: 'Forbidden' };
  assert.equal((await perimeter.execute(p)).ok, true);
  for (reply of [{ status: 200, text: 'Forbidden' }, { status: 403, text: 'Oops' },
    { status: 403, text: 'Forbidden', serverTiming: 'render;dur=1' }]) {
    assert.equal((await perimeter.execute(p)).ok, false);
  }
});
