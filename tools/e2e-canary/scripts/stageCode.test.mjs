import assert from 'node:assert/strict';
import test from 'node:test';
import { codesOf, sameCode, stageCode } from './stageCode.mjs';

test('stage code records collect the code descriptors of every node that answers', async () => {
  const timing = 'project;dur=74, route;dur=3, versions;dur=0;desc="code=db9d29c820+60450e9142 content=601098ad97"';
  const answers = [timing, 'route;dur=2', timing.replace('db9d29c820', '1111111111'), timing];
  const asked = [];
  const record = await stageCode('stage-vps', {
    probes: 4,
    pause: 0,
    fetchImpl: async (url, init) => {
      asked.push([url, init.headers['cache-control']]);
      const serverTiming = answers[asked.length - 1];
      return new Response('page', { headers: { 'server-timing': serverTiming } });
    },
  });
  assert.deepEqual(asked, Array.from({ length: 4 }, () => ['https://mosetta.link/', 'no-cache']));
  assert.deepEqual(record.codes, ['1111111111+60450e9142', 'db9d29c820+60450e9142']);
  assert.equal(record.target, 'stage-vps');
  assert.deepEqual(codesOf(''), []);
  assert.deepEqual(codesOf('versions;dur=0;desc="content=601098ad97"'), []);
  await assert.rejects(stageCode('prod', { fetchImpl: async () => new Response() }), /Unsupported target "prod"/);
});

test('a stage that cannot be read yields an unreadable record instead of a throw', async () => {
  const record = await stageCode('stage-cf', {
    probes: 2,
    pause: 0,
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.deepEqual(record.codes, []);
  assert.equal(record.unreadable, 'fetch failed');
  assert.equal(record.target, 'stage-cf');
});

test('two records name the same code only when every node answers as before', () => {
  const before = { codes: ['a+b', 'c+d'] };
  assert.equal(sameCode(before, { codes: ['c+d', 'a+b'] }), false);
  assert.equal(sameCode(before, { codes: ['a+b', 'c+d'] }), true);
  assert.equal(sameCode(before, { codes: ['a+b', 'c+e'] }), false);
  assert.equal(sameCode(before, { codes: ['a+b'] }), false);
  assert.equal(sameCode(undefined, before), false);
});
