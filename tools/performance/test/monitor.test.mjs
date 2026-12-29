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

test('Rust primary uses a read-only lease, rejects peers and reports RT metrics without Caddy', () => {
  const monitor = fileURLToPath(new URL('../runner/monitor.py', import.meta.url));
  execFileSync('python3', ['-IB', '-c', `
import importlib.util, json, sys, tempfile, io
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('monitor', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
hosts = json.load(sys.stdin)
def reject(fn, error=RuntimeError):
    try:
        fn()
    except error:
        return
    raise AssertionError('Expected rejection')

with patch.object(m.subprocess, 'check_output') as docker:
    docker.return_value = 'vps-mosetta-rt-1'
    assert m.detect_runtime()
    docker.return_value += '\\nvps-caddy-1'
    reject(m.detect_runtime)
    docker.return_value = 'vps-edge-runtime-1\\nvps-caddy-1'
    assert not m.detect_runtime()
m.native = True
m.pid, m.edge = '123', 'vps-mosetta-rt-1'
m.revision = 'sha256:' + 'a' * 64
m.inspect = lambda name, field: '123'
m.ticks_per_second = 100
health = dict(ok=True, runtime='mosetta-rt', nodeId='vps10gb-primary', role='primary',
    embeddedSql=dict(role='primary', local=True, primary=True), cluster=dict(directConnected=True),
    engine=dict(engine_name='v8', total_invocations=14, total_errors=1, cached_contexts=8,
                context_cache_hits=6, context_cache_misses=8),
    sql=dict(open_dbs=4, total_reads=42, total_writes=5), edge_cache=dict(hits=2, misses=3))
def read_health(url, timeout):
    assert url == 'http://127.0.0.1:9001/__mosetta_vps_health__'
    return io.StringIO(json.dumps(health))
m.urlopen = read_health
with patch.object(m.os, 'listdir', return_value=['0','1','2']):
    metrics = m.health()
    assert metrics['v8Invocations'] == 14 and metrics['openFds'] == 3 and metrics['openDbs'] == 4
    health['balancer'] = ['remote']
    reject(m.health)
    health['balancer'] = None
    health['nodeId'] = 'vps4gb'
    reject(m.health)
    health['nodeId'] = 'vps10gb-primary'
    m.pid = '456'
    reject(m.health)
    m.pid = '123'
assert m.thread_kind('mosetta-v8-wd-0') is None
keys = [(i, m.thread_kind(name)) for i, name in enumerate(('mosetta-rt', 'mosetta-v8-1', 'mosetta-v8-2', 'sql-w-app'))]
cpu = m.breakdown(dict.fromkeys(keys, 0), dict(zip(keys, (10, 60, 80, 35))), 1)
assert (cpu['mainCpu'], cpu['workerCpu'], cpu['hottestWorker'], cpu['sqlCpu']) == (10, 140, 80, 35)
events = []
m.emit = lambda **event: events.append(event)
m.admin = lambda *args: sys.exit('Unexpected Caddy call')
m.health = lambda: metrics
def interrupted(route, timeout):
    assert route is None and timeout == 1200
    reject(lambda: m.hold_lease(hosts), BlockingIOError)
    raise TimeoutError('interrupted')

with tempfile.TemporaryDirectory() as d:
    m.group = d
    m.serve = interrupted
    reject(lambda: m.hold_lease(['other.example']), ValueError)
    for _ in range(2):
        reject(lambda: m.hold_lease(hosts), TimeoutError)
assert events == [dict(restored=True), dict(restored=True)]
`, monitor], { input: JSON.stringify(hostsFor(origins.slice(0, 2))) });
});

test('a measurement holds the stage lock through route cleanup and refuses unfinished switches', () => {
  const monitor = fileURLToPath(new URL('../runner/monitor.py', import.meta.url));
  execFileSync('python3', ['-IB', '-c', `
import fcntl, importlib.util, sys, tempfile
from pathlib import Path
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('monitor', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

def refuse(root, error):
    try:
        with m.stage_lease(root):
            raise AssertionError('Should not have reached the monitor')
    except error:
        return
    raise AssertionError('Expected rejection')

with tempfile.TemporaryDirectory() as tmp, patch.object(m, 'detect_runtime', return_value=False) as detect:
    root = Path(tmp)
    lock = root / '.stage-node-deploy.lock'
    with lock.open('a') as other:
        fcntl.flock(other, fcntl.LOCK_EX)
        refuse(root, BlockingIOError)
    for marker in ['.stage-legacy-rollout', '.stage-legacy-pending', '.stage-rt-starting',
                   '.stage-worker-resume-pending', '.stage-primary-resume-pending']:
        (root / marker).touch()
        refuse(root, RuntimeError)
        (root / marker).unlink()
    detect.assert_not_called()
    with m.stage_lease(root) as native:
        assert not native
        refuse(root, BlockingIOError)
    (root / '.stage-rt-active').touch()
    refuse(root, RuntimeError)
    detect.return_value = True
    try:
        with m.stage_lease(root) as native:
            assert native
            raise TimeoutError('probe failed')
    except TimeoutError:
        pass
    with lock.open('a') as other:
        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
`, monitor]);
});
