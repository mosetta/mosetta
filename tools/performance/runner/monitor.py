"""One SSH lease. Pin only these ephemeral sites, stream cgroup v2 samples, undo on EOF."""
import json
import os
import re
import select
import subprocess
import sys
import time
from copy import deepcopy
from pathlib import Path
from urllib.request import urlopen


def inspect(container, template):
    return subprocess.check_output(['docker', 'inspect', '-f', template, container], text=True).strip()


routes = '/config/apps/http/servers/srv0/routes'


def admin(path, method='GET', value=None):
    cmd = ['nsenter', '-t', caddy, '-n', 'curl', '--max-time', '6', '-fsS', '-X', method]
    if value is not None:
        cmd.extend(['-H', 'Content-Type: application/json', '--data-binary', '@-'])
    return subprocess.check_output(cmd + ['http://127.0.0.1:2019' + path],
                                   input=json.dumps(value).encode(), timeout=8)


def health():
    with urlopen('http://' + address + ':9000/__mosetta_vps_health__', timeout=4) as response:
        data = json.load(response)
    if not (data['ok'] and data['nodeId'] == 'vps10gb' and data['embeddedSql']['role'] == 'primary'
            and data['embeddedSql']['local'] and data['embeddedSql']['primary']
            and data['cluster']['directConnected'] and inspect(edge, '{{.State.Pid}}') == pid
            and re.fullmatch('[0-9a-f]{40}', revision)):
        raise RuntimeError('Stage primary is not ready')


def snapshot():
    cpu = list(map(int, Path('/proc/stat').read_text().splitlines()[0].split()[1:9]))
    ticks = int((group / 'cpu.stat').read_text().split()[1])
    io = (group / 'io.stat').read_text()
    counters = [sum(map(int, re.findall(key + r'=(\d+)', io))) for key in ('rbytes', 'wbytes')]
    return time.monotonic(), sum(cpu), cpu[3], ticks, *counters, cpu[7], cpu[4]


def threads():
    result = {}
    for process in (group / 'cgroup.procs').read_text().split():
        for path in Path('/proc', process, 'task').glob('*/stat'):
            try:
                tid, rest = path.read_text().split(' (', 1)
                name, values = rest.split(') ', 1)
                if name in ('MainThread', 'workerd', 'tokio-runtime-w', 'libuv-worker', 'mosetta-sql'):
                    result[(tid, name)] = sum(map(int, values.split()[11:13]))
            except (FileNotFoundError, ProcessLookupError):
                continue
    return result


def breakdown(prev, curr, dt):
    loads = [(key[1], 100 * (t - prev.get(key, t)) / (dt * ticks_per_second))
             for key, t in curr.items()]
    workers = [v for n, v in loads if n == 'workerd']
    return dict(mainCpu=round(sum(v for n, v in loads if n == 'MainThread'), 1),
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
    emit(ready=revision)
    while not select.select([sys.stdin], [], [], 1)[0]:
        current = snapshot()
        dt, total, idle, usage, reads, writes, steal, io_wait = [a-b for a, b in zip(current, previous)]
        previous = current
        if current[0] - initial[0] > timeout:
            raise TimeoutError('Stage lease expired')
        available = int(re.search(r'MemAvailable:\s+(\d+)', Path('/proc/meminfo').read_text())[1])
        anon = int(re.search(r'^anon (\d+)', (group / 'memory.stat').read_text(), re.M)[1])
        current_threads = threads()
        if current[0] - checked > 5:
            if json.loads(admin('/id/' + route['@id'])) != route:
                raise RuntimeError('Primary route changed during measurement')
            checked = current[0]
        emit(**breakdown(previous_threads, current_threads, dt), cpu=round(100*(1-idle/max(1, total)), 1), edgeCpu=round(usage/dt/10000, 1),
             steal=round(100*steal/max(1,total),2), ioWait=round(100*io_wait/max(1,total),2),
             freeMb=available//1024, rssMb=anon//1048576,
             readMb=round(reads/dt/1048576, 2), writeMb=round(writes/dt/1048576, 2))
        previous_threads = current_threads


def lease_route(route_list, hosts):
    if len(hosts) not in (2, 10) or not all(
            re.fullmatch('stress-perf-' + tag + r'-[a-f0-9]{10}\.mosetta\.link', host)
            for tag, host in zip('abcdefghij', hosts)):
        raise ValueError('Expected two or ten ordered temporary stage subdomains')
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


if __name__ == '__main__':
    ticks_per_second = os.sysconf('SC_CLK_TCK')
    edge = 'vps-edge-runtime-1'
    pid = inspect(edge, '{{.State.Pid}}')
    revision = inspect(edge, '{{index .Config.Labels "org.opencontainers.image.revision"}}')
    address = inspect(edge, '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
    group = Path('/sys/fs/cgroup' + Path('/proc/' + pid + '/cgroup').read_text().strip().split('::')[1])
    caddy = inspect('vps-caddy-1', '{{.State.Pid}}')
    health()
    if sys.argv[1:] == ['check']:
        emit(version=revision)
    else:
        hold_lease(sys.argv[1:])
