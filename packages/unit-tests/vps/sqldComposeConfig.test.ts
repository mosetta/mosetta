import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEPLOY_VPS = path.resolve(HERE, '..', '..', '..', 'deploy', 'vps');

function serviceBlock(yaml: string, serviceName: string): string {
  const startRe = new RegExp(`^  ${serviceName}:\\s*$`, 'm');
  const startMatch = startRe.exec(yaml);
  if (!startMatch) throw new Error(`Service "${serviceName}" not found`);
  const after = yaml.slice(startMatch.index);
  const nextMatch = /\n {2}[a-z][a-z0-9_-]*:\s*\n|\n(?:volumes|networks):/m.exec(after.slice(startMatch[0].length));
  return nextMatch ? after.slice(0, startMatch[0].length + nextMatch.index) : after;
}

function defaultMaxNamespaces(block: string): { readonly envVar: string; readonly value: number } {
  const match = /--max-active-namespaces\s*\n\s*-\s*"?\$\{([A-Z0-9_]+):-(\d+)\}"?/.exec(block);
  if (!match) throw new Error(`Missing --max-active-namespaces flag in:\n${block}`);
  return { envVar: match[1], value: Number(match[2]) };
}

describe('deploy/vps sqld compose configuration', () => {
  const primaryYaml = fs.readFileSync(path.join(DEPLOY_VPS, 'docker-compose.yml'), 'utf8');
  const releaseYaml = fs.readFileSync(path.join(DEPLOY_VPS, 'docker-compose.release.yml'), 'utf8');
  const workerYaml = fs.readFileSync(path.join(DEPLOY_VPS, 'docker-compose.worker.yml'), 'utf8');

  it.each([
    { file: 'docker-compose.yml', service: 'sqld', yaml: primaryYaml },
    { file: 'docker-compose.release.yml', service: 'sqld', yaml: releaseYaml },
    { file: 'docker-compose.worker.yml', service: 'sqld-replica', yaml: workerYaml },
  ])('configures json-file log rotation, nofile ulimits, and healthcheck for $service in $file', ({ service, yaml }) => {
    const block = serviceBlock(yaml, service);
    expect(block).toMatch(/logging:\s*\n\s+driver:\s*json-file/);
    expect(block).toMatch(/max-size:\s*"\d+[mg]"/i);
    expect(block).toMatch(/max-file:\s*"\d+"/);
    expect(block).toMatch(/ulimits:\s*\n\s+nofile:\s*\n\s+soft:\s*65536\s*\n\s+hard:\s*65536/);
    expect(block).toMatch(/healthcheck:[\s\S]*GET \/health HTTP\/1\.0/);
  });

  it('keeps primary --max-active-namespaces strictly larger than replica and uses a separate worker env var', () => {
    const primary = defaultMaxNamespaces(serviceBlock(primaryYaml, 'sqld'));
    const release = defaultMaxNamespaces(serviceBlock(releaseYaml, 'sqld'));
    const worker = defaultMaxNamespaces(serviceBlock(workerYaml, 'sqld-replica'));

    expect(primary).toEqual(release);
    expect(primary.envVar).toBe('SQLD_MAX_ACTIVE_NAMESPACES');
    expect(worker.envVar).toBe('SQLD_REPLICA_MAX_ACTIVE_NAMESPACES');
    expect(primary.value).toBeGreaterThanOrEqual(512);
    expect(worker.value).toBeGreaterThanOrEqual(64);
    expect(primary.value).toBeGreaterThanOrEqual(worker.value * 4);
  });
});
