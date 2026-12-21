// The cold path checks every tarball name and integrity before issuing a publish.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const input = JSON.parse(readFileSync(new URL('./inputs.json', import.meta.url)));
const root = resolve(process.argv[2]);
const registry = 'https://registry.npmjs.org';
const targets = ['linux-x64', 'linux-arm64', 'darwin-arm64'];

async function visible({ name, version, integrity }) {
  const endpoint = registry + '/' + encodeURIComponent(name) + '/' + version + '?check=' + randomUUID();
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(20000), cache: 'no-store' });
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  assert(response.ok, 'Registry status ' + response.status);
  const pkg = await response.json();
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, version);
  assert.equal(pkg.dist.integrity, integrity, 'Published archive differs. Increment the native version.');
  return true;
}

const plan = [];
for (const target of targets) {
  const dir = join(root, 'native-' + target);
  assert.equal(readdirSync(dir).filter(x => x.endsWith('.tgz')).length, 2);
  for (const pkg of ['isolate', 'sql']) {
    const name = '@mosetta/' + pkg + '-' + target;
    const version = input[pkg].version;
    const file = join(dir, 'mosetta-' + pkg + '-' + target + '-' + version + '.tgz');
    const data = JSON.parse(execFileSync('tar', ['-xOzf', file, 'package/package.json'], { encoding: 'utf8' }));
    assert.equal(data.name, name);
    assert.equal(data.version, version);
    assert.equal(data.scripts, undefined);
    const integrity = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
    const item = { name, version, file, integrity };
    if (!await visible(item)) plan.push(item);
  }
}
for (const item of plan) {
  console.log('Publishing', item.name, item.version);
  execFileSync('npm', ['publish', item.file, '--access', 'public', '--tag', 'latest',
    '--ignore-scripts', '--provenance', '--registry', registry], { cwd: root, stdio: 'inherit' });
}
const pending = new Set(plan);
for (let i = 0; i < 80 && pending.size; i++) {
  for (const entry of pending) {
    if (await visible(entry)) {
      console.log('Verified', entry.name, entry.version);
      pending.delete(entry);
    }
  }
  if (pending.size) await sleep(10000);
}
assert.equal(pending.size, 0, 'Registry visibility timeout for: ' + [...pending].map(x => x.name).join(', '));
