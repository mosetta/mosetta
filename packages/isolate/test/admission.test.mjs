import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Loader } from '../src/loader-base.mjs';

test('capacity responses remain identical while per-request decisions distinguish the failing guard', async () => {
  const loader = new Loader({ perSite: 1, threshold: 1 });
  const now = Date.now();
  for (const [name, reason] of [['sys:bundle', 'system-busy'], ['prj:site:line', 'site-busy']]) {
    const request = new Request('https://test.invalid/');
    loader.calls.add({ site: name });
    const response = loader.checkCapacity(name, now, request, name);
    assert.equal(response.status, 503);
    assert.equal(await response.text(), 'Worker capacity unavailable');
    assert.equal(response.headers.get('retry-after'), '1');
    assert.equal(loader.takeAdmission(request.clone()), undefined);
    assert.equal(loader.takeAdmission(request), reason);
    assert.equal(loader.takeAdmission(request), undefined);
  }
  const request = new Request('https://test.invalid/');
  loader.record('acme', 'timeout');
  assert.equal(loader.checkCapacity('acme', now, request, 'prj:acme:line').status, 503);
  assert.equal(loader.takeAdmission(request), 'cooldown');
  assert.equal(loader.checkCapacity('acme', now + 61000, request, 'prj:acme:line'), undefined);
  assert.equal(loader.stats.rejected, 3);
});
