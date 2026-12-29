"""One SSH lease. Pin only these ephemeral sites, stream cgroup v2 samples, undo on EOF."""
import fcntl
import json
import os
import re
import select
import subprocess
import sys
import time
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
from urllib.request import urlopen


def inspect(container, template):
    return subprocess.check_output(['docker', 'inspect', '-f', template, container], text=True).strip()


routes = '/config/apps/http/servers/srv0/routes'
native = False


def detect_runtime():
    running = set(subprocess.check_output(['docker', 'ps', '--format', '{{.Names}}'], text=True).splitlines())
    if 'vps-mosetta-rt-1' in running:
        if {'vps-caddy-1', 'vps-edge-runtime-1'} & running:
            raise RuntimeError('Ambiguous primary runtime')
        return True
    if not {'vps-caddy-1', 'vps-edge-runtime-1'} <= running:
        raise RuntimeError('Missing stage primary')
    return False



def admin(path, method='GET', value=None):
    cmd = ['nsenter', '-t', caddy, '-n', 'curl', '--max-time', '6', '-fsS', '-X', method]
    if value is not None:
        cmd.extend(['-H', 'Content-Type: application/json', '--data-binary', '@-'])
    return subprocess.check_output(cmd + ['http://127.0.0.1:2019' + path],
                                   input=json.dumps(value).encode(), timeout=8)


def health():
    endpoint = '127.0.0.1:9001' if native else address + ':9000'
    with urlopen('http://' + endpoint + '/__mosetta_vps_health__', timeout=4) as response:
        data = json.load(response)
    if native and (data.get('runtime') != 'mosetta-rt' or data.get('role') != 'primary'
                   or data.get('balancer') or data['engine']['engine_name'] != 'v8'):
        raise RuntimeError('Expected direct Rust primary with no balancing peers')
    nodes = ('vps10gb', 'vps10gb-primary') if native else ('vps10gb',)
    if not (data['ok'] and data['nodeId'] in nodes and data['embeddedSql']['role'] == 'primary'
            and data['embeddedSql']['local'] and data['embeddedSql']['primary']
            and data['cluster']['directConnected'] and inspect(edge, '{{.State.Pid}}') == pid
            and re.fullmatch(r'(?:[0-9a-f]{40}|sha256:[0-9a-f]{64})' if native else r'[0-9a-f]{40}', revision)):
        raise RuntimeError('Stage primary is not ready')
    if not native:
        return {}
    engine, sql = data['engine'], data['sql']
    return dict(v8Invocations=engine['total_invocations'], v8Errors=engine['total_errors'],
                cachedContexts=engine['cached_contexts'], contextHits=engine['context_cache_hits'],
                contextMisses=engine['context_cache_misses'], openDbs=sql['open_dbs'],
                sqlWrites=sql['total_writes'], sqlReads=sql['total_reads'],
                htmlHits=data['edge_cache']['hits'], htmlMisses=data['edge_cache']['misses'],
                openFds=len(os.listdir('/proc/' + pid + '/fd')))


def snapshot():
    cpu = list(map(int, Path('/proc/stat').read_text().splitlines()[0].split()[1:9]))
    ticks = int((group / 'cpu.stat').read_text().split()[1])
    io = (group / 'io.stat').read_text()
    counters = [sum(map(int, re.findall(key + r'=(\d+)', io))) for key in ('rbytes', 'wbytes')]
    return time.monotonic(), sum(cpu), cpu[3], ticks, *counters, cpu[7], cpu[4]


def thread_kind(name):
    if re.fullmatch(r'mosetta-v8-[0-9]+', name):
        return 'v8'
    if name.startswith('sql-w-'):
        return 'mosetta-sql'
    if name in ('MainThread', 'workerd', 'tokio-runtime-w', 'libuv-worker', 'mosetta-sql', 'mosetta-rt'):
        return name
    return None


def threads():
    result = {}
    for process in (group / 'cgroup.procs').read_text().split():
        for path in Path('/proc', process, 'task').glob('*/stat'):
            try:
                tid, rest = path.read_text().split(' (', 1)
                name, values = rest.split(') ', 1)
                name = thread_kind(name)
                if name:
                    result[(tid, name)] = sum(map(int, values.split()[11:13]))
            except (FileNotFoundError, ProcessLookupError):
                continue
    return result


def breakdown(prev, curr, dt):
    loads = [(key[1], 100 * (t - prev.get(key, t)) / (dt * ticks_per_second))
             for key, t in curr.items()]
    workers = [v for n, v in loads if n in ('workerd', 'v8')]
    return dict(mainCpu=round(sum(v for n, v in loads if n in ('MainThread', 'mosetta-rt')), 1),
                nativeCpu=round(sum(v for n, v in loads if n in ('tokio-runtime-w', 'mosetta-sql', 'libuv-worker')), 1),
                tokioCpu=round(sum(v for n, v in loads if n == 'tokio-runtime-w'), 1),
                uvCpu=round(sum(v for n, v in loads if n == 'libuv-worker'), 1),
                sqlCpu=round(sum(v for n, v in loads if n == 'mosetta-sql'), 1),
                workerCpu=round(sum(workers), 1), hottestWorker=round(max(workers, default=0), 1))


def emit(**data):
    print(json.dumps(data), flush=True)


def serve(route, timeout):
    initial = previous = snapshot()
    previous_threads = threads()
    checked = initial[0]
    previous_counts = health() if native else {}
    emit(ready=revision, runtime='mosetta-rt' if native else 'edge-runtime')
    while not select.select([sys.stdin], [], [], 1)[0]:
        current = snapshot()
        dt, total, idle, usage, reads, writes, steal, io_wait = [a-b for a, b in zip(current, previous)]
        previous = current
        if current[0] - initial[0] > timeout:
            raise TimeoutError('Stage lease expired')
        available = int(re.search(r'MemAvailable:\s+(\d+)', Path('/proc/meminfo').read_text())[1])
        anon = int(re.search(r'^anon (\d+)', (group / 'memory.stat').read_text(), re.M)[1])
        current_threads = threads()
        metrics = {}
        if native:
            counts = health()
            gauges = ('cachedContexts', 'openDbs', 'openFds')
            metrics = {key: value if key in gauges else value - previous_counts[key]
                       for key, value in counts.items()}
            if any(value < 0 for value in metrics.values()):
                raise RuntimeError('Primary metric counters reset')
            previous_counts = counts
        elif current[0] - checked > 5:
            if json.loads(admin('/id/' + route['@id'])) != route:
                raise RuntimeError('Primary route changed during measurement')
            checked = current[0]
        emit(**metrics, **breakdown(previous_threads, current_threads, dt), cpu=round(100*(1-idle/max(1, total)), 1), edgeCpu=round(usage/dt/10000, 1),
             steal=round(100*steal/max(1,total),2), ioWait=round(100*io_wait/max(1,total),2),
             freeMb=available//1024, rssMb=anon//1048576,
             readMb=round(reads/dt/1048576, 2), writeMb=round(writes/dt/1048576, 2))
        previous_threads = current_threads


def validate_hosts(hosts):
    if len(hosts) not in (2, 10) or not all(
            re.fullmatch('stress-perf-' + tag + r'-[a-f0-9]{10}\.mosetta\.link', host)
            for tag, host in zip('abcdefghij', hosts)):
        raise ValueError('Expected two or ten ordered temporary stage subdomains')


def lease_route(route_list, hosts):
    validate_hosts(hosts)
    if any(str(item.get('@id', '')).startswith('perf-lease-') for item in route_list):
        raise RuntimeError('Another performance test holds the stage')
    wildcard, = [item for item in route_list if item.get('match') == [{'host': ['*.mosetta.link']}]]
    route = deepcopy(wildcard)
    route['match'] = [{'host': hosts}]
    route['@id'] = 'perf-lease-' + hosts[0].split('.')[0]
    branches = route['handle'][0]['routes']
    proxy, = [h for item in branches for h in item['handle'] if h['handler'] == 'reverse_proxy']
    local, = [item for item in proxy['upstreams'] if item['dial'] == 'edge-runtime:9000']
    proxy['upstreams'] = [local]
    if len(hosts) == 10:
        # Measure a fixed Caddy response without forwarding to the host or reading a file.
        branches.insert(0, {
            'match': [{'method': ['GET'], 'path': ['/__perf_static__']}],
            'handle': [{
                'handler': 'static_response', 'status_code': 200,
                'headers': {'Content-Type': ['text/plain'], 'Cache-Control': ['no-store']},
                'body': 'mosetta-static-v1\n'.ljust(1024, 'x'),
            }],
            'terminal': True,
        })
    return route


def hold_lease(hosts):
    if native:
        # Direct ingress has no Caddy route to pin. An advisory lock on the
        # cgroup directory lasts only as long as this monitor process.
        validate_hosts(hosts)
        fd = os.open(group, os.O_DIRECTORY | os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                serve(None, 2400 if len(hosts) == 10 else 1200)
            finally:
                health()
                emit(restored=True)
        finally:
            os.close(fd)
        return
    # Insert, never overwrite existing routes. Remove only this lease, even on failure.
    route = lease_route(json.loads(admin(routes)), hosts)
    key = route['@id']
    try:
        admin(routes + '/0', 'PUT', route)
        if json.loads(admin('/id/' + key)) != route:
            raise RuntimeError('Route verification failed')
        serve(route, 2400 if len(hosts) == 10 else 1200)
    finally:
        if any(item.get('@id') == key for item in json.loads(admin(routes))):
            admin('/id/' + key, 'DELETE')
        if any(item.get('@id') == key for item in json.loads(admin(routes))):
            raise RuntimeError('Temporary route still present')
        health()
        emit(restored=True)


@contextmanager
def stage_lease(root=Path('/opt/mosetta/deploy/vps')):
    # This monitor runs over SSH. GitHub concurrency alone cannot exclude a
    # manual runtime switch while a temporary Caddy route is being removed.
    with (root / '.stage-node-deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for marker in ('.stage-legacy-rollout', '.stage-legacy-pending', '.stage-rt-starting',
                       '.stage-primary-resume-pending', '.stage-worker-resume-pending'):
            if os.path.lexists(root / marker):
                raise RuntimeError(f'Stage transition in progress ({marker})')
        selected = detect_runtime()
        if (root / '.stage-rt-active').is_file() != selected:
            raise RuntimeError('Stage ownership marker disagrees with the running primary')
        yield selected


if __name__ == '__main__':
    with stage_lease() as native:
        ticks_per_second = os.sysconf('SC_CLK_TCK')
        edge = 'vps-mosetta-rt-1' if native else 'vps-edge-runtime-1'
        pid = inspect(edge, '{{.State.Pid}}')
        revision = inspect(edge, '{{index .Config.Labels "org.opencontainers.image.revision"}}')
        if native and revision in ('', '<no value>'):
            # Local RT images can lack an OCI revision. Pin the immutable image ID.
            revision = inspect(edge, '{{.Image}}')
        if not native:
            address = inspect(edge, '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
            caddy = inspect('vps-caddy-1', '{{.State.Pid}}')
        group = Path('/sys/fs/cgroup' + Path('/proc/' + pid + '/cgroup').read_text().strip().split('::')[1])
        health()
        if sys.argv[1:] == ['check']:
            emit(version=revision, runtime='mosetta-rt' if native else 'edge-runtime')
        else:
            hold_lease(sys.argv[1:])
