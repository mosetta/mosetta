import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../../.github/scripts/deployStageVps.sh', import.meta.url));
const applyScript = fileURLToPath(new URL('../../../deploy/vps/apply-stage-node.sh', import.meta.url));
const root = fileURLToPath(new URL('../../..', import.meta.url));
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function deploy({ fail = '', mode = '1', ready: eligible = '', disagree = false, role = 'cluster' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mosetta-vps-deploy-test-'));
  dirs.push(dir);
  const log = join(dir, 'ssh.log');
  const archive = join(dir, 'builder.tar');
  writeFileSync(archive, '');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(join(dir, 'git'), '#!/bin/sh\nprintf "%040d\\n" 0\n', { mode: 0o700 });
  writeFileSync(join(dir, 'ssh'), `#!/bin/bash
set -eu
while [[ $# -gt 0 && $1 == -* ]]; do shift 2; done
host=$1
shift
if [[ $1 != bash ]]; then exit 0; fi
phase=$5
printf '%s %s\n' "$host" "$phase" >> "$TEST_LOG"
if [[ "$host $phase" == "$TEST_FAIL" ]]; then exit 17; fi
if [[ "$phase" == rolling-ready && "$TEST_ELIGIBLE" != *"$host"* ]]; then exit 1; fi
if [[ "$phase" == probe-indexes ]]; then
  if [[ $TEST_DISAGREE == yes && $host == worker.test ]]; then
    printf 'different\n'
  else
    printf 'matching\n'
  fi
fi
`, { mode: 0o700 });

  const result = spawnSync('bash', [script, role], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: dir + ':' + process.env.PATH,
      VPS_HOST: 'primary.test',
      VPS_PRIMARY: 'primary.test',
      VPS_WORKER: 'worker.test',
      STAGE_MUTABLE_OBJECTS_SQL: mode,
      STAGE_BUILDER_ARCHIVE: archive,
      TEST_LOG: log,
      TEST_FAIL: fail,
      TEST_ELIGIBLE: eligible,
      TEST_DISAGREE: disagree ? 'yes' : 'no',
    },
  });
  return { status: result.status, stderr: result.stderr, commands: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
}

function stageNode(role: 'primary' | 'worker') {
  const dir = mkdtempSync(join(tmpdir(), 'mosetta-vps-node-test-'));
  dirs.push(dir);
  const deployDir = join(dir, 'deploy', 'vps');
  const dist = join(dir, 'packages', 'vps', 'dist');
  mkdirSync(deployDir, { recursive: true });
  mkdirSync(dist, { recursive: true });
  const revision = 'a'.repeat(40);
  writeFileSync(join(dist, 'stage-incoming-revision'), revision);
  const scriptCopy = join(deployDir, 'apply-stage-node.sh');
  copyFileSync(applyScript, scriptCopy);
  writeFileSync(join(dir, 'flock'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(join(dir, 'docker'), `#!/bin/bash
set -eu
joined=" $* "
[[ $joined == *' config '* ]] || exit 0
[[ -z \${S3_MUTABLE_OBJECTS_SQL+x} ]] || exit 20
file=.env
[[ $joined != *' --env-file .env.worker '* ]] || file=.env.worker
flag=$(sed -n 's/^S3_MUTABLE_OBJECTS_SQL=//p' "$file" | tail -n1)
printf '{"services":{"edge-runtime":{"environment":{"S3_MUTABLE_OBJECTS_SQL":"%s"}},"caddy":{"environment":{"S3_MUTABLE_OBJECTS_SQL":"%s"}}}}\n' "$flag" "$flag"
`, { mode: 0o700 });
  const source = '# operator comment\nS3_MUTABLE_OBJECTS_SQL=0\nUNRELATED="unchanged"';
  const envFile = join(deployDir, role === 'primary' ? '.env' : '.env.worker');
  writeFileSync(envFile, source, { mode: 0o600 });
  const arm = () => spawnSync('bash', [scriptCopy, role, revision, 'arm', '1'], {
    encoding: 'utf8',
    env: { PATH: dir + ':' + process.env.PATH },
  });
  return { arm, envFile, source };
}

describe('stage VPS SQL ingress rollout', () => {
  it('prepares and stops both writers before arming SQL mode or starting either node', () => {
    const result = deploy();
    expect(result.status).toBe(0);
    expect(result.commands).toEqual([
      'primary.test prepare', 'worker.test prepare',
      'primary.test rolling-ready',
      'primary.test quiesce', 'worker.test quiesce',
      'primary.test arm', 'worker.test arm',
      'primary.test ingress',
      'primary.test activate', 'worker.test activate',
      'primary.test probe-indexes', 'worker.test probe-indexes',
      'primary.test publish-api', 'primary.test complete', 'worker.test complete',
    ]);
  });

  it.each(['worker.test prepare', 'worker.test quiesce', 'worker.test arm', 'primary.test ingress'])(
    'does not reopen either writer if %s fails, and a fresh invocation repeats the barriers',
    (fail) => {
      const failed = deploy({ fail });
      expect(failed.status).toBe(17);
      expect(failed.commands.at(-1)).toBe(fail);
      expect(failed.commands.some(command => command.endsWith(' activate'))).toBe(false);
      const retried = deploy();
      expect(retried.status).toBe(0);
      expect(retried.commands.indexOf('worker.test quiesce')).toBeLessThan(retried.commands.indexOf('primary.test activate'));
    },
  );

  it('fails when the direct-node probes disagree', () => {
    const result = deploy({ disagree: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Stage nodes disagree');
    expect(result.commands.some(command => command.endsWith(' complete'))).toBe(false);
  });

  it('keeps the rollout incomplete if publishing the system API fails', () => {
    const result = deploy({ fail: 'primary.test publish-api' });
    expect(result.status).toBe(17);
    expect(result.commands.at(-1)).toBe('primary.test publish-api');
    expect(result.commands.some(command => command.endsWith(' complete'))).toBe(false);
  });

  it('can repeat the cluster barriers after a worker activation failure', () => {
    const failed = deploy({ fail: 'worker.test activate' });
    expect(failed.status).toBe(17);
    expect(failed.commands.slice(-3)).toEqual(['primary.test ingress', 'primary.test activate', 'worker.test activate']);
    const retried = deploy();
    expect(retried.status).toBe(0);
    expect(retried.commands.slice(3, 7)).toEqual(['primary.test quiesce', 'worker.test quiesce', 'primary.test arm', 'worker.test arm']);
  });

  it('updates eligible SQL nodes in order without changing their active ingress', () => {
    const result = deploy({ ready: 'primary.test worker.test' });
    expect(result.status).toBe(0);
    expect(result.commands).toEqual([
      'primary.test prepare', 'worker.test prepare',
      'primary.test rolling-ready', 'worker.test rolling-ready',
      'primary.test deploy', 'worker.test deploy',
      'primary.test probe-indexes', 'worker.test probe-indexes',
      'primary.test publish-api', 'primary.test complete', 'worker.test complete',
    ]);
  });

  it('uses the full barrier when the worker cannot confirm SQL readiness', () => {
    const result = deploy({ ready: 'primary.test' });
    expect(result.status).toBe(0);
    expect(result.commands.slice(2, 8)).toEqual([
      'primary.test rolling-ready', 'worker.test rolling-ready',
      'primary.test quiesce', 'worker.test quiesce', 'primary.test arm', 'worker.test arm',
    ]);
  });

  it.each(['primary.test deploy', 'worker.test deploy'])(
    'does not stop the peer again or enter the full barrier when rolling %s fails',
    (fail) => {
      const result = deploy({ ready: 'primary.test worker.test', fail });
      expect(result.status).toBe(17);
      expect(result.commands.at(-1)).toBe(fail);
      expect(result.commands.some(command => command.endsWith(' quiesce') || command.endsWith(' complete'))).toBe(false);
    },
  );

  it('retains the rolling deployment before selection but requires both nodes for SQL mode', () => {
    expect(deploy({ mode: '0' }).commands).toEqual(['primary.test deploy', 'worker.test deploy']);
    expect(deploy({ role: 'primary' })).toMatchObject({ status: 2, commands: [] });
  });

  it.each(['primary', 'worker'] as const)('persists SQL mode for an ordinary Compose recreation on the %s', (role) => {
    const node = stageNode(role);
    expect(node.arm()).toMatchObject({ status: 0, stderr: '' });
    expect(readFileSync(node.envFile, 'utf8')).toBe(node.source + '\nS3_MUTABLE_OBJECTS_SQL=1\n');
    expect(node.arm()).toMatchObject({ status: 0, stderr: '' });
    expect(readFileSync(node.envFile, 'utf8')).toBe(node.source + '\nS3_MUTABLE_OBJECTS_SQL=1\n');
  });
});
