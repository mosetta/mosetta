import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assignment, discover, mixV1 } from '../runner/catalog.mjs';
import { stageRun, stopCondition } from '../runner/load.mjs';
import { hostsFor } from '../runner/monitor.mjs';

test('auto discovery and pinned weights give both tenants the same workload', async () => {
  const cases = await discover();
  for (const id of mixV1) assert.ok(cases.has(id));
  const assignments = Array.from({ length: 20 }, (_, i) => assignment(mixV1, i, 20, false));
  for (const p of [0, 1]) assert.deepEqual(assignments.filter(([j]) => j === p).map(([, id]) => id), mixV1);
  const control = Array.from({ length: 400 }, (_, i) => assignment(mixV1, i, 20, true));
  assert.equal(control.filter(([j]) => j === 1).length, 20);
});

test('reject other targets, unknown operations, deployment hosts and shell input before setup', () => {
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  for (const [id, target] of [['catalog.read', 'stage-cf'], ['catalog.read', 'prod'], ['missing', 'stage-vps']]) {
    const run = spawnSync(process.execPath, [cli, 'run', id, '--target', target], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Use list or run/);
  }
  const a = 'https://stress-perf-a-0123456789.mosetta.link';
  const b = a.replace('-a-', '-b-');
  assert.equal(hostsFor([a, b])[0], new URL(a).hostname);
  for (const url of [b + '/foo', b + ';id', a, 'https://mosetta.link', b.replace('link', 'org')]) {
    assert.throws(() => hostsFor([a, url]));
  }
});

test('SSR requires both project and request data inside the returned page', async () => {
  const ssr = (await discover()).get('catalog.ssr');
  const project = { marker: 'A', path: '/catalog', origin: 'https://example.test', client: {
    request: async () => ({ status: 200, text: '<section data-request="17"><h1>Catalog-A</h1></section>' }),
  } };
  assert.ok((await ssr.execute(project, 17)).ok);
  assert.equal((await ssr.execute(project, 18)).ok, false);
  assert.equal((await ssr.execute({ ...project, marker: 'B' }, 17)).ok, false);
});

test('back off on application errors, saturation and loss of monitoring', async () => {
  const failure = (status) => ({ status, ok: false });
  assert.equal(stopCondition({ samples: [failure(200)] }), 'invalid application result');
  assert.equal(stopCondition({ samples: [failure(429)] }), 'rate limited');
  assert.equal(stopCondition({ samples: Array(3).fill(failure(503)) }), 'repeated failures');
  assert.equal(stopCondition({ samples: [], dropped: 5 }), 'missed starts');
  const { stage, stop } = await stageRun({ target: 5, seconds: 1, watch: { healthy: false, samples: [] },
    signal: new AbortController().signal });
  assert.equal(stage.scheduled, 0);
  assert.ok(stop);
  await assert.rejects(stageRun({ seconds: 1, target: 321 }));
});

test('one open-loop generator dispatches before prior responses complete and drains in flight', async () => {
  let seq = 0;
  const cases = new Map([['read', { execute: () => new Promise(resolve => {
    setTimeout(() => resolve({ status: 200, ok: true }), 140);
  }) }]]);
  const { stage, stop } = await stageRun({ projects: [{ marker: 'A' }, { marker: 'B' }], target: 20,
    seconds: 1, watch: { healthy: true, last: Date.now(), samples: [] }, signal: new AbortController().signal,
    nextId: () => ++seq, cases, ids: ['read'] });
  assert.equal(stop, null);
  assert.equal(stage.samples.length, 20);
  assert.ok(stage.peakActive > 1);
  assert.ok(stage.generator.completedInWindow < 20);
  assert.ok(stage.elapsed > 1);
});

test('mixed ramp holds public renders constant, includes all signed-in work and isolates B', async () => {
  const { mixV2 } = await import('../runner/catalog.mjs');
  for (const target of [2, 5, 15, 320]) {
    for (const isolation of [true, false]) {
      const rows = Array.from({ length: 60 * target }, (_, i) => assignment(mixV2, i, target, isolation));
      for (const project of [0, 1]) {
        const ids = rows.filter(([p]) => p === project).map(([, id]) => id);
        assert.equal(ids.filter(id => id === 'catalog.ssr').length, 15);
        assert.deepEqual(ids.filter(id => id !== 'catalog.ssr').slice(0, 14), [...mixV2, ...mixV2]);
        if (isolation && project === 1) assert.equal(ids.length, 60);
      }
    }
  }
  assert.equal(stopCondition({ samples: [{ status: 200, ok: false, limited: true }] }), 'rate limited');
});
