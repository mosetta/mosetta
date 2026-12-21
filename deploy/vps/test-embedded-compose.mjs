import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const cwd = fileURLToPath(new URL('.', import.meta.url));
for (const primary of [true, false]) {
  const files = primary
    ? ['docker-compose.yml', 'docker-compose.compact.yml', 'docker-compose.embedded.yml']
    : ['docker-compose.worker.yml', 'docker-compose.compact-worker.yml', 'docker-compose.embedded-worker.yml'];
  const settings = { PATH: process.env.PATH, HOME: process.env.HOME, MOSETTA_ENV_FILE: '/dev/null' };
  for (const file of files) {
    for (const [, name] of readFileSync(cwd + file, 'utf8').matchAll(/\$\{([A-Z0-9_]+):\?/g)) settings[name] = 'test-fixture';
  }
  Object.assign(settings, {
    WORKER_BIND_IP: '10.0.0.2', CLUSTER_BIND_IP: '10.0.0.1', PRIMARY_HOST: '10.0.0.1',
    MOSETTA_SQL_TLS: '/srv/sql-tls', MOSETTA_SQL_DATA: '/srv/sql', MOSETTA_STORAGE_PATH: '/srv/objects',
    MOSETTA_SQL_IMAGE: 'test-embedded:local',
  });
  const result = execFileSync('docker', ['compose', '--env-file', '/dev/null',
    ...files.flatMap(file => ['-f', file]), ...(primary ? ['--profile', 'backup', '--profile', 'builder'] : []),
    'config', '--format', 'json'], { cwd, env: settings, encoding: 'utf8' });
  const { services } = JSON.parse(result);
  assert(!services.sqld && !services['sqld-replica']);
  const host = services['edge-runtime'];
  assert.equal(host.image, settings.MOSETTA_SQL_IMAGE);
  assert.equal(host.build, undefined);
  assert.equal(host.user, 'node');
  assert.equal(host.environment.MOSETTA_SQL_DIR, '/data/sql');
  assert.equal(host.volumes.find(x => x.target === '/run/sql-tls').read_only, true);
  assert.equal(host.volumes.find(x => x.target === '/data/sql').source, '/srv/sql');
  const tcp = host.ports.filter(x => [5001, 5002].includes(x.target));
  assert.equal(tcp.length, primary ? 2 : 0);
  assert(tcp.every(p => p.host_ip === settings.CLUSTER_BIND_IP));
  assert(!host.ports.some(x => [8080, 8081, 8088, 18080, 18081].includes(x.target)));
  if (primary) {
    assert(host.networks.mosetta.aliases.includes('sqld'));
    assert(services.backup.depends_on['edge-runtime']);
  }
  console.log('Verified embedded profile', Object.keys(services));
}
