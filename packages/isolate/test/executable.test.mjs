import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const workerd = 'MOSETTA_CPU_LIMIT request used_us=0 MOSETTA_STARTUP_CPU_MS';
const guard = 'fixture guard';
const hash = text => createHash('sha256').update(text).digest('hex');

// Copy the wrapper so these tests never touch installed packages or the release manifest.
async function fixture(t, target, glibc = '2.36', darwin = '23.0.0') {
  const root = await mkdtemp(join(tmpdir(), 'mosetta-isolate-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [platform, arch] = target.split('-');
  for (const [key, value] of Object.entries({ platform, arch })) {
    const descriptor = Object.getOwnPropertyDescriptor(process, key);
    Object.defineProperty(process, key, { value });
    t.after(() => Object.defineProperty(process, key, descriptor));
  }
  t.mock.method(os, 'release', () => darwin);
  t.mock.method(process.report, 'getReport', () => ({ header: { glibcVersionRuntime: glibc } }));
  for (const key of ['MOSETTA_WORKERD_BINARY', 'MOSETTA_WORKERD_SHA256']) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }

  const source = join(root, 'src');
  await cp(new URL('../src', import.meta.url), source, { recursive: true });
  const name = '@mosetta/isolate-' + target;
  const dir = join(root, 'node_modules', name);
  const pkg = { name, version: '0.0.1', exports: { './package.json': './package.json' } };
  const files = { workerd: hash(workerd) };
  if (platform === 'linux') files['workerd.guard'] = hash(guard);
  const manifest = join(source, 'artifacts.json');
  const pin = () => writeFile(manifest, JSON.stringify({ [target]: { name, version: pkg.version, files } }));
  await pin();
  await mkdir(dir, { recursive: true });
  const metadata = join(dir, 'package.json');
  await writeFile(metadata, JSON.stringify(pkg));
  const binary = join(dir, 'workerd');
  await writeFile(binary, workerd);
  if (platform === 'linux') await writeFile(binary + '.guard', guard);
  const load = file => import(pathToFileURL(join(source, file)).href);
  return {
    ...await load('executable.mjs'), ...await load('pool.mjs'), ...await load('loader.mjs'),
    dir, binary, metadata, pkg, files, manifest, pin,
  };
}

for (const target of ['linux-x64', 'linux-arm64', 'darwin-arm64']) {
  test('both constructors select the pinned ' + target + ' package and reject a changed binary', async t => {
    const f = await fixture(t, target);
    const selection = f.resolveExecutable();
    assert.equal(selection.binary, await realpath(f.binary));
    assert.equal(await f.checkBinary(selection), await f.identity(selection));
    const pool = new f.IsolatePool();
    const loader = new f.WorkerdLoader();
    t.after(() => Promise.all([pool.dispose(), loader.dispose()]));
    await writeFile(f.binary, workerd + 'tampered');
    for (const host of [pool, loader]) {
      await assert.rejects(host.ready(), /pinned workerd binary/);
      assert.equal(host.snapshot().starts, 0);
    }
  });
}

test('Linux verifies the guard and includes it in the identity checked before every spawn', async t => {
  const f = await fixture(t, 'linux-x64');
  const selection = f.resolveExecutable();
  const verified = await f.checkBinary(selection);
  await writeFile(f.binary + '.guard', 'new guard');
  assert.notEqual(await f.identity(selection), verified);
  const pool = new f.IsolatePool();
  t.after(() => pool.dispose());
  await assert.rejects(pool.ready(), /pinned workerd\.guard/);
  assert.equal(pool.snapshot().starts, 0);
  delete f.files['workerd.guard'];
  await f.pin();
  assert.throws(() => new f.WorkerdLoader(), /Invalid workerd artifact manifest/);
});

test('rejects optional dependency metadata mismatches', async t => {
  const f = await fixture(t, 'darwin-arm64');
  for (const change of [{ version: '9.0.0' }, { name: 'other' }]) {
    await writeFile(f.metadata, JSON.stringify({ ...f.pkg, ...change }));
    assert.throws(() => new f.IsolatePool(), /Expected @mosetta\/isolate-darwin-arm64@0.0.1/);
  }
});

test('reports a missing optional package', async t => {
  const missing = await fixture(t, 'linux-arm64');
  await rm(missing.dir, { recursive: true });
  assert.throws(() => new missing.WorkerdLoader(), /isolate-linux-arm64@0.0.1.*optional dependencies/);
});

test('complete overrides bypass the npm manifest and never mix with another source', async t => {
  const f = await fixture(t, 'linux-x64');
  await rm(f.manifest);
  process.env.MOSETTA_WORKERD_BINARY = 'env';
  assert.throws(() => new f.WorkerdLoader(), /MOSETTA_WORKERD_SHA256/);
  const options = { binary: 'explicit', sha256: hash(workerd) };
  assert.deepEqual(f.resolveExecutable(options.binary, options.sha256), { ...options, binary: resolve('explicit') });
  process.env.MOSETTA_WORKERD_SHA256 = hash(guard).toUpperCase();
  assert.deepEqual(f.resolveExecutable(), { binary: resolve('env'), sha256: hash(guard) });
  for (const override of [{ binary: 'explicit' }, { sha256: hash(guard) }, { ...options, binary: '' }, { ...options, sha256: 'x' }])
    assert.throws(() => new f.IsolatePool(override), /binary and sha256/);
  delete process.env.MOSETTA_WORKERD_BINARY;
  assert.throws(() => new f.IsolatePool(), /MOSETTA_WORKERD_BINARY/);
});

test('native Windows gives actionable WSL2 instructions', async t => {
  const f = await fixture(t, 'win32-x64');
  assert.throws(() => new f.IsolatePool(), /Linux Node.js inside WSL2/);
});

test('the packaged Linux runtime requires glibc', async t => {
  const f = await fixture(t, 'linux-x64', null);
  assert.throws(() => new f.WorkerdLoader(), /requires glibc/);
});

test('auto preserves strict verification on a supported host', async t => {
  const f = await fixture(t, 'darwin-arm64');
  assert.equal(f.resolveEngine(), 'workerd');
  assert.equal(f.resolveEngine('auto'), 'workerd');
  assert.throws(() => f.resolveEngine('other'), /auto/);
  const pool = new f.IsolatePool({ engine: 'auto' });
  assert.equal(pool.engine, 'workerd');
  t.after(() => pool.dispose());
  await writeFile(f.binary, 'wrong');
  await assert.rejects(pool.ready(), /pinned workerd binary/);
  assert.equal(pool.engine, 'workerd');
  assert.equal(pool.snapshot().starts, 0);
});

test('auto does not replace a missing package on glibc Linux', async t => {
  const f = await fixture(t, 'linux-x64');
  await rm(f.dir, { recursive: true });
  assert.throws(() => f.createLoader({ engine: 'auto' }), /optional dependencies/);
  const node = f.createLoader({ engine: 'node' });
  assert.equal(node.engine, 'node');
  await node.dispose();
});

for (const target of ['win32-x64', 'darwin-x64', 'linux-arm64']) {
  test('auto selects Node on unsupported ' + target + ' but never suppresses native overrides', async t => {
    const f = await fixture(t, target, null);
    assert.equal(f.resolveEngine('auto'), 'node');
    const pool = new f.IsolatePool({ engine: 'auto' });
    t.after(() => pool.dispose());
    assert.equal(pool.engine, 'node');
    const guest = await pool.create({ source: 'export function ok() { return 42; }' });
    assert.equal(await guest.call('ok'), 42);
    assert.throws(() => f.createLoader({ engine: 'auto', binary: 'bad' }), /WSL2|SHA-256/);
    process.env.MOSETTA_WORKERD_SHA256 = 'bogus';
    assert.equal(f.resolveEngine('auto'), 'workerd');
    assert.throws(() => new f.IsolatePool({ engine: 'auto' }), /WSL2|SHA-256/);
    assert.equal(f.resolveEngine('node'), 'node');
  });
}

for (const [platform, glibc, kernel, expected] of [
  ['linux-x64', '2.33', undefined, 'node'],
  ['linux-arm64', '2.34', undefined, 'workerd'],
  ['darwin-arm64', undefined, '22.6.0', 'node'],
  ['darwin-arm64', undefined, '23.0.0', 'workerd'],
]) {
  test('auto uses the documented runtime baseline for ' + platform + ' ' + (glibc ?? kernel), async t => {
    const f = await fixture(t, platform, glibc, kernel);
    assert.equal(f.resolveEngine('auto'), expected);
  });
}
