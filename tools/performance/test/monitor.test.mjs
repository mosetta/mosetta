import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hostsFor } from '../runner/monitor.mjs';

const origins = [...'abcdefghij'].map(tag => `https://stress-perf-${tag}-123456abcd.mosetta.link`);

test('only ordered pairs and full A–J sets of ephemeral HTTPS origins reach SSH', () => {
  for (const n of [2, 10]) {
    const sites = origins.slice(0, n);
    assert.deepEqual(hostsFor(sites), sites.map(origin => new URL(origin).hostname));
  }
  for (const invalid of [[], origins.slice(0, 1), origins.slice(0, 9), [...origins, origins[0]],
    origins.toReversed(), origins.with(9, origins[8]), Array(2)]) {
    assert.throws(() => hostsFor(invalid));
  }
  for (const value of ['https://mosetta.link', origins[9].replace('link', 'org'), origins[9].replace('https', 'http'),
    origins[9] + '/x', origins[9] + ';id', origins[9] + '?token=private', origins[9] + '\n']) {
    assert.throws(() => hostsFor(origins.with(9, value)));
  }
});

// Exercise the exact Python route builder and cleanup in memory. No SSH, Docker or server.
function simulate(hosts) {
  const monitor = fileURLToPath(new URL('../runner/monitor.py', import.meta.url));
  return JSON.parse(execFileSync('python3', ['-IB', '-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('monitor', sys.argv[1])
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)
hosts = json.load(sys.stdin)
guard = {'match': [{'path': ['/private']}], 'handle': [{'handler': 'static_response', 'status_code': 403}]}
proxy = {'handler': 'reverse_proxy', 'upstreams': [{'dial': 'edge-runtime:9000'}, {'dial': 'remote:9000'}]}
routes = [{'match': [{'host': ['*.mosetta.link']}], 'handle': [{'handler': 'subroute', 'routes': [guard, {'handle': [proxy]}]}]}]
before = json.dumps(routes)
result = {}

def admin(path, method='GET', value=None):
    if path == monitor.routes and method == 'GET':
        return json.dumps(routes)
    if path == monitor.routes + '/0' and method == 'PUT':
        routes.insert(0, value)
        return
    assert path == '/id/' + routes[0]['@id']
    if method == 'DELETE':
        routes.pop(0)
        return
    return json.dumps(routes[0])

def interrupted(route, timeout):
    result.update(route=route, timeout=timeout)
    try:
        monitor.lease_route(routes, hosts)
    except RuntimeError:
        result['locked'] = True
    raise TimeoutError('simulated interruption')

monitor.admin = admin
monitor.serve = interrupted
monitor.health = lambda: result.update(checked=True)
monitor.emit = lambda **event: result.update(event)
try:
    monitor.hold_lease(hosts)
except ValueError:
    result.update(rejected=True)
except TimeoutError:
    pass
assert json.dumps(routes) == before
print(json.dumps(result))
`, monitor], { input: JSON.stringify(hosts), encoding: 'utf8' }));
}

test('pins only temporary origins and restores the original routes after interruption', () => {
  for (const n of [2, 10]) {
    const hosts = hostsFor(origins.slice(0, n));
    const { route, locked, checked, restored, timeout } = simulate(hosts);
    assert.ok(locked && checked && restored);
    assert.equal(timeout, n === 10 ? 2400 : 1200);
    assert.deepEqual(route.match, [{ host: hosts }]);
    const branches = route.handle[0].routes;
    assert.equal(branches.length, n === 10 ? 3 : 2);
    assert.equal(branches.at(-2).handle[0].status_code, 403);
    assert.deepEqual(branches.at(-1).handle[0].upstreams, [{ dial: 'edge-runtime:9000' }]);
    if (n === 10) {
      assert.deepEqual(branches[0], {
        match: [{ method: ['GET'], path: ['/__perf_static__'] }],
        handle: [{
          handler: 'static_response', status_code: 200,
          headers: { 'Content-Type': ['text/plain'], 'Cache-Control': ['no-store'] },
          body: 'mosetta-static-v1\n'.padEnd(1024, 'x'),
        }],
        terminal: true,
      });
    }
  }
});

test('remote validation independently rejects malformed stage targets', () => {
  const hosts = hostsFor(origins);
  for (const invalid of [hosts.slice(0, 3), hosts.with(9, hosts[8]), hosts.with(7, 'other.mosetta.link')]) {
    assert.deepEqual(simulate(invalid), { rejected: true });
  }
});
