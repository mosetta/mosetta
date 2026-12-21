// Build once on a POSIX host. The smoke jobs receive only this fixture and the npm archives.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../..');
const output = path.resolve(process.argv[2]);
const registry = process.argv[3] === '--registry';
const app = path.join(output, 'app');
const archives = path.join(output, 'archives');
const packages = path.join(repo, 'packages');
const fixture = path.join(packages, 'integration-tests/test/fixtures/renderapp');
const manifest = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));

fs.mkdirSync(output);
fs.mkdirSync(app);
fs.mkdirSync(archives);

const dependencies = {};
for (const name of ['react', 'react-dom', 'scheduler']) {
  dependencies[name] = manifest(repo).pnpm.overrides[name];
}

// pnpm pack rewrites workspace: ranges. Pin every local dependency to the corresponding
// archive so that npm never needs an unpublished version from the registry.
const roots = ['@mosetta/cli', '@mosetta/react', '@mosetta/sql', '@mosetta/isolate'];
if (registry) {
  const expected = {};
  for (const name of [...roots, '@mosetta/node-host', '@mosetta/dev-runtime']) {
    expected[name] = manifest(path.join(packages, name.slice('@mosetta/'.length))).version;
  }
  fs.writeFileSync(path.join(app, 'expected.json'), JSON.stringify(expected));
  for (const name of roots) dependencies[name] = 'latest';
}
// When the CLI version changes, use the actual registry copies of unchanged
// dependencies. Repacking an old version would silently rewrite its workspace
// pins and hide mismatched DI containers until after publication.
const base = process.env.RELEASE_BASE;
function previousVersion(name) {
  const file = 'packages/' + name.slice('@mosetta/'.length) + '/package.json';
  const options = { cwd: repo, encoding: 'utf8' };
  if (!execFileSync('git', ['ls-tree', '--name-only', base, '--', file], options).trim()) return undefined;
  return JSON.parse(execFileSync('git', ['show', base + ':' + file], options)).version;
}
const release = !registry && base && previousVersion('@mosetta/cli') !== manifest(path.join(packages, 'cli')).version;
const closure = new Set(registry ? [] : roots);
for (const name of closure) {
  const cwd = path.join(packages, name.slice('@mosetta/'.length));
  const pkg = manifest(cwd);
  assert.equal(pkg.name, name);
  assert.ok(!pkg.private);
  if (release && previousVersion(name) === pkg.version) {
    if (roots.includes(name)) dependencies[name] = pkg.version;
    continue;
  }
  const deps = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
  for (const [dep, version] of Object.entries(deps)) {
    if (version.startsWith('workspace:')) closure.add(dep);
  }

  execFileSync('pnpm', ['pack', '--pack-destination', archives], { cwd });
  const tarball = name.slice(1).replace('/', '-') + '-' + pkg.version + '.tgz';
  assert.ok(fs.existsSync(path.join(archives, tarball)), tarball);
  dependencies[name] = 'file:../archives/' + tarball;
}

const { name, version, exports } = manifest(fixture);
const pkg = { name, version, private: true, exports: { './*': exports['./*'] }, mosetta: {}, dependencies };
fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify(pkg, null, 2));
for (const dir of ['tiles/main', 'tiles/hello', 'tiles/fallback', 'pages/home']) {
  fs.cpSync(path.join(fixture, dir), path.join(app, dir), { recursive: true });
}
// The fixture's home route normally renders only a shell. Require the actual server-rendered tile.
const home = path.join(app, 'pages/home/versions/1.json');
const page = JSON.parse(fs.readFileSync(home, 'utf8'));
fs.writeFileSync(home, JSON.stringify({ ...page, ssr: true }));
fs.copyFileSync(path.join(import.meta.dirname, 'smoke.mjs'), path.join(app, 'smoke.mjs'));
console.log('Packed', fs.readdirSync(archives).length, 'workspace packages');
