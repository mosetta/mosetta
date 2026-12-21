// Run on the target architecture. The build jobs have no publishing permission.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const target = process.platform + '-' + process.arch;
assert.equal(target, process.argv[2]);
const input = JSON.parse(readFileSync(new URL('./inputs.json', import.meta.url)));
const output = resolve(process.argv[3]);
const temp = mkdtempSync(join(tmpdir(), 'native-build-'));
const linux = process.platform === 'linux';
const root = linux ? (process.arch === 'x64' ? 'amd64' : 'arm64') : target;
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
mkdirSync(output, { recursive: true });

function fetchBuild(pkg) {
  const tree = execFileSync('git', ['rev-parse', 'HEAD:packages/' + pkg + '/native'], { encoding: 'utf8' }).trim();
  assert.equal(tree, input[pkg].tree, 'Refresh the build pins for ' + pkg);
  const [id, digest] = input[pkg][target];
  const archive = join(temp, pkg + '.zip');
  const dir = join(temp, pkg);
  const buffer = execFileSync('gh', ['api', 'repos/mosetta/mosetta/actions/artifacts/' + id + '/zip'], { maxBuffer: 150 * 1024 ** 2 });
  writeFileSync(archive, buffer);
  assert.equal(sha(archive), digest, 'Untrusted native build');
  execFileSync('unzip', ['-q', archive, '-d', dir]);
  return join(dir, root);
}

function pack(dir, destination) {
  const file = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', destination],
    { cwd: dir, encoding: 'utf8' }).trim();
  return join(destination, file);
}

const install = [];
for (const pkg of ['isolate', 'sql']) {
  const source = fetchBuild(pkg);
  const dir = join(temp, 'native-' + pkg);
  mkdirSync(dir);
  const name = '@mosetta/' + pkg + '-' + target;
  const version = input[pkg].version;
  const wrapper = resolve('packages', pkg);
  const workerd = pkg === 'isolate';
  const file = workerd ? 'workerd' : 'sqld.node';
  const binary = join(dir, file);
  copyFileSync(join(source, file), binary);
  assert.equal(sha(binary), readFileSync(join(source, file + '.sha256'), 'utf8').trim().split(/\s/)[0]);
  chmodSync(binary, workerd ? 0o755 : 0o644);
  const files = {};
  if (workerd) {
    cpSync('.github/native/workerd', dir, { recursive: true });
    const sources = JSON.parse(readFileSync(new URL('./mpl.json', import.meta.url)));
    mkdirSync(join(dir, 'mpl-src'));
    for (const item of sources) {
      const file = join(dir, 'mpl-src', item.name + '-' + item.version + '.crate');
      execFileSync('curl', ['-fsSL', '--retry', '3', '--proto', '=https', '-o', file, item.url]);
      assert.equal(sha(file), item.sha256);
    }
    if (linux) {
      // The npm package already targets glibc. Link the parent-death helper dynamically.
      execFileSync('cc', ['-O2', '-std=gnu11', '-Wall', '-Wextra', '-Werror', join(wrapper, 'native/guard.c'), '-o', binary + '.guard']);
      chmodSync(binary + '.guard', 0o755);
      files['workerd.guard'] = sha(binary + '.guard');
    } else {
      execFileSync('strip', ['-S', '-x', binary]);
      execFileSync('codesign', ['--force', '--sign', '-', binary]);
      execFileSync('codesign', ['--verify', binary]);
    }
    execFileSync(binary, ['--version'], { stdio: 'inherit' });
  } else {
    copyFileSync(join(wrapper, 'LICENSE'), join(dir, 'LICENSE'));
    copyFileSync(join(source, 'libsql-notices.txt'), join(dir, 'libsql-notices.txt'));
  }
  files[file] = sha(binary);
  const entry = { name, version, files };
  json(join(output, pkg + '.json'), entry);
  console.log(entry);
  json(join(dir, 'package.json'), {
    name, version, description: 'Native runtime for @mosetta/' + pkg + ' (' + target + ')',
    os: [process.platform], cpu: [process.arch], ...(linux ? { libc: ['glibc'] } : {}),
    license: workerd ? 'SEE LICENSE IN LICENSE' : 'MIT',
    repository: { type: 'git', url: 'git+https://github.com/mosetta/mosetta.git', directory: 'packages/' + pkg },
    exports: { './package.json': './package.json' }, publishConfig: { access: 'public' },
  });
  writeFileSync(join(dir, 'README.md'), '# ' + name + '\n\nInstalled automatically by @mosetta/' + pkg +
    '. Install the parent package to use this binary. See the included license notices.\n');
  install.push(pack(dir, output));

  // Exercise the real automatic resolution path using only the two local tarballs per wrapper.
  const test = join(temp, 'wrapper-' + pkg);
  cpSync(join(wrapper, 'src'), join(test, 'src'), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(wrapper, 'package.json')));
  manifest.optionalDependencies = { [name]: version };
  json(join(test, 'package.json'), manifest);
  json(join(test, 'src/artifacts.json'), { [target]: entry });
  install.push(pack(test, temp));
}

const app = join(temp, 'consumer');
mkdirSync(app);
json(join(app, 'package.json'), { private: true });
copyFileSync('.github/native/smoke.mjs', join(app, 'smoke.mjs'));
execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...install], { cwd: app, stdio: 'inherit' });
execFileSync(process.execPath, ['smoke.mjs', target], { cwd: app, stdio: 'inherit' });
