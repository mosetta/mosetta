import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';

const load = createRequire(import.meta.url);
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

function packagedBinding() {
  const target = `${process.platform}-${process.arch}`;
  if (process.platform === 'win32') {
    throw new Error('@mosetta/sql has no native Windows build. Install and run with Linux Node.js inside WSL2');
  }
  if (process.platform === 'linux' && !process.report?.getReport().header.glibcVersionRuntime) {
    throw new Error('@mosetta/sql requires glibc on Linux. Use a glibc-based distribution or provide your own build');
  }

  // Only the wrapper supplies the trusted digest. Bundled hosts with an explicit
  // binary can run without node_modules or an adjacent artifacts.json.
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(new URL('../artifacts.json', import.meta.url), 'utf8'));
  } catch (cause) {
    throw new Error('Cannot read @mosetta/sql/src/artifacts.json. Keep @mosetta/sql external or provide binary and sha256', { cause });
  }
  const artifact = manifest[target];
  if (!artifact) throw new Error(`No @mosetta/sql build for ${target}. Provide binary and sha256`);
  const { name, version, files } = artifact;
  const sha256 = files?.['sqld.node'];
  if (name !== `@mosetta/sql-${target}` || typeof version !== 'string' || !version || !validDigest(sha256)) {
    throw new Error(`Invalid @mosetta/sql artifact for ${target}`);
  }
  let metadata;
  try {
    metadata = load.resolve(`${name}/package.json`);
  } catch (cause) {
    throw new Error(`Missing ${name}@${version}. Reinstall with npm install --include=optional`, { cause });
  }
  const installed = JSON.parse(readFileSync(metadata, 'utf8'));
  if (installed.name !== name || installed.version !== version) {
    throw new Error(`Expected ${name}@${version}. Reinstall @mosetta/sql with its optional dependencies`);
  }
  return { binary: join(dirname(metadata), 'sqld.node'), sha256 };
}

// A loaded native module is cached by pathname. Never treat a changed file
// as an upgrade of code that is already mapped in this process.
let loaded;
export function loadBinding(binary, sha256) {
  // An incomplete override is an error. Never fill in its missing half from
  // another source, even if a matching package happens to be installed.
  if (binary === undefined && sha256 === undefined) {
    binary = process.env.MOSETTA_SQL_BINARY;
    sha256 = process.env.MOSETTA_SQL_SHA256;
    if (binary === undefined && sha256 === undefined) ({ binary, sha256 } = packagedBinding());
  }
  if (typeof binary !== 'string' || !isAbsolute(binary) || !binary.endsWith('.node')) {
    throw new TypeError('Provide an absolute .node path in binary or MOSETTA_SQL_BINARY');
  }
  if (!validDigest(sha256)) {
    throw new TypeError('Provide the trusted SHA-256 in sha256 or MOSETTA_SQL_SHA256');
  }
  const path = realpathSync(binary);
  if (!path.endsWith('.node')) throw new TypeError('Expected a native .node file');
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (digest !== sha256.toLowerCase()) throw new Error('SQL binary SHA-256 mismatch');
  if (loaded) {
    if (loaded.digest !== digest || loaded.path !== path) throw new Error('Restart Node to change SQL binaries');
    return loaded.binding;
  }
  const binding = load(path);
  for (const name of ['start', 'stop', 'create', 'query', 'release', 'health', 'fence']) {
    if (typeof binding[name] !== 'function') throw new Error('Unsupported SQL binding');
  }
  loaded = { digest, path, binding };
  return binding;
}
