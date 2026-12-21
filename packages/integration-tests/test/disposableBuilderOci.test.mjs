import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { brokerTransport } from '../../vps/src/vpsApiGateway.ts';
import { packBuildArchive } from '../../cli/src/buildArchivePacker.mjs';
import { parseTar, writeTar } from '../../tar/src/tar.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const docker = promisify(execFile);
const image = process.env.MOSETTA_TEST_BUILDER_IMAGE;
const root = fileURLToPath(new URL('./fixtures/renderapp', import.meta.url));

async function until(read) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const value = await read();
    if (value) return value;
    await pause(125);
  }
  throw new Error('Timed out waiting for the local OCI fixture');
}

function sourceJob(label, delay = 0) {
  const files = {
    'package.json': JSON.stringify({ name: 'oci-fixture', version: '1.0.0', devDependencies: { '@mosetta/build': 'file:./tooling', ...(process.env.MOSETTA_TEST_NPM_REGISTRY ? { 'is-number': '7.0.0' } : {}) } }),
    'tooling/package.json': JSON.stringify({ name: '@mosetta/build', version: '1.0.0', exports: { './node': './node.mjs' } }),
    'tooling/node.mjs': `
      export async function buildDirectory() {
        if (process.env.MOSETTA_BUILDER_TOKEN !== undefined) throw new Error('Broker credential reached job');
        if (globalThis.fixtureLabel !== undefined) throw new Error('Previous build label present');
        globalThis.fixtureLabel = ${JSON.stringify(label)};
        await new Promise(resolve => setTimeout(resolve, ${delay}));
        return { fs: { files: new Map([['label.txt', globalThis.fixtureLabel]]) } };
      }`,
  };
  return writeTar(Object.entries(files).map(([name, data]) => ({ name: 'sources/' + name, data: Buffer.from(data) })));
}

// Opt in with an image built from apps/builder/Dockerfile. Everything uses a unique local name.
it.skipIf(!image)('runs separate OCI builds and accepts a new job after an interrupted container', async () => {
  const suffix = randomUUID();
  const broker = 'mosetta-test-broker-' + suffix;
  const credential = randomUUID();
  const volume = 'mosetta-test-registry-' + suffix;
  const args = (...args) => docker('docker', args);
  await args('volume', 'create', volume);
  try {
    await docker('docker', ['run', '--detach', '--name', broker, '--user', '0:0', '--publish', '127.0.0.1::8080',
      '--env', 'MOSETTA_BUILDER_TOKEN',
      '--mount', 'type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock',
      '--mount', 'type=volume,src=' + volume + ',dst=/run/mosetta-registry', image, 'node', 'broker.mjs'],
    { env: { ...process.env, MOSETTA_BUILDER_TOKEN: credential } });
    const port = (await args('port', broker, '8080/tcp')).stdout.trim();
    const url = 'http://' + port;
    const send = brokerTransport(url, credential, fetch);
    await until(() => send(url + '/ping').then((r) => r.status === 204, () => false));
    expect((await fetch(url + '/ping')).status).toBe(401);
    for (const path of ['/build', '/build-sources']) {
      const denied = await fetch(url + path, { method: 'POST', headers: { authorization: 'Bearer ' + randomUUID() } });
      expect(denied.status).toBe(401);
    }
    const build = (path, body) => send(url + path, { method: 'POST', body });
    const filesOf = async (response) => {
      expect(response.status).toBe(200);
      const entries = new Map(parseTar(new Uint8Array(await response.arrayBuffer())).map((e) => [e.name, e.data]));
      const report = JSON.parse(new TextDecoder().decode(entries.get('report.json')));
      expect(report.ok, report.output ?? report.error).toBe(true);
      return entries;
    };
    const archive = await packBuildArchive({ root, frameworkDir: nodeBinding.frameworkDir, mode: 'development' });
    expect([...(await filesOf(await build('/build', archive))).keys()].some((name) => name.startsWith('out/'))).toBe(true);
    const labelOf = async (name) => new TextDecoder().decode((await filesOf(await build('/build-sources', sourceJob(name)))).get('out/label.txt'));
    expect(await labelOf('first project')).toBe('first project');
    const pending = build('/build-sources', sourceJob('interrupted', 60_000));
    const list = async () => (await args('ps', '-q', '--filter', 'label=mosetta.builder.volume=' + volume)).stdout.trim();
    const job = await until(list);
    const jobEnv = JSON.parse((await args('inspect', '--format', '{{json .Config.Env}}', job)).stdout);
    expect(jobEnv.some(value => value.startsWith('MOSETTA_BUILDER_TOKEN=') || value.includes(credential))).toBe(false);
    const config = JSON.parse((await args('inspect', '--format', '{{json .HostConfig}}', job)).stdout);
    expect(config.NetworkMode).toBe('none');
    expect(config.ReadonlyRootfs).toBe(true);
    expect(config.Memory).toBe(2 * 1024 ** 3);
    const mounts = JSON.parse((await args('inspect', '--format', '{{json .Mounts}}', job)).stdout);
    expect(mounts.map((m) => [m.Destination, m.RW])).toEqual([['/run/mosetta-registry', false]]);
    await args('kill', job);
    expect((await pending).status).toBe(502);
    expect(await labelOf('second project')).toBe('second project');
    expect(await list()).toBe('');
  } finally {
    await args('rm', '--force', broker).catch(() => undefined);
    const remaining = (await args('ps', '-aq', '--filter', 'label=mosetta.builder.volume=' + volume)).stdout.trim().split(/\s+/).filter(Boolean);
    for (const id of remaining) await args('rm', '--force', id);
    await args('volume', 'rm', volume);
  }
}, 180_000);
