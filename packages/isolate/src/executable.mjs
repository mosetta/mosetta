import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

// Keep OS detection independent of the installed package and binary. Missing
// files, permission errors and failed integrity checks must never select Node.
export function supportsPackagedWorkerd() {
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    const kernel = Number(os.release().split('.')[0]);
    if (!Number.isSafeInteger(kernel) || kernel <= 0) throw Error('Unknown Darwin version');
    return kernel >= 23; // macOS 14
  }
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) return false;
  const version = process.report.getReport().header.glibcVersionRuntime;
  if (version == null) return false;
  const match = /^(\d+)\.(\d+)(?:\.|$)/.exec(version);
  if (!match) throw Error('Unknown glibc version');
  return Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 34);
}

function installedExecutable() {
  const target = process.platform + '-' + process.arch;
  if (!supportsPackagedWorkerd())
    throw Error('Packaged workerd requires glibc 2.34+ on Linux x64/arm64 or macOS 14+ arm64. Use engine: "node" for trusted code.');

  // A bundled host can supply its own executable without shipping npm artifacts.
  // Read only data from the optional package. The wrapper owns the trusted hashes.
  const artifacts = JSON.parse(readFileSync(new URL('./artifacts.json', import.meta.url), 'utf8'));
  const entry = artifacts[target];
  if (!entry) throw Error('Missing workerd artifact manifest entry for ' + target);
  const { name, version, files } = entry;
  const linux = process.platform === 'linux';
  if (name !== '@mosetta/isolate-' + target || !version || !digest(files?.workerd) || (linux && !digest(files['workerd.guard'])))
    throw Error('Invalid workerd artifact manifest for ' + target);
  let metadata;
  try {
    metadata = createRequire(import.meta.url).resolve(name + '/package.json');
  } catch (cause) {
    throw Error('Missing ' + name + '@' + version + '. Install @mosetta/isolate with optional dependencies enabled.', { cause });
  }
  const installed = JSON.parse(readFileSync(metadata, 'utf8'));
  if (installed.name !== name || installed.version !== version) throw Error('Expected ' + name + '@' + version);
  return {
    binary: join(dirname(metadata), 'workerd'),
    sha256: files.workerd.toLowerCase(),
    guardSha256: linux ? files['workerd.guard'].toLowerCase() : undefined,
  };
}

export function resolveExecutable(binary, sha256) {
  if (process.platform === 'win32') throw Error('Native Windows is unsupported. Install and run Linux Node.js inside WSL2.');
  // A partial override must never be paired with a digest from another source.
  if (binary === undefined && sha256 === undefined) {
    binary = process.env.MOSETTA_WORKERD_BINARY;
    sha256 = process.env.MOSETTA_WORKERD_SHA256;
    if (binary === undefined && sha256 === undefined) return installedExecutable();
  }
  if (typeof binary !== 'string' || !binary.trim() || !digest(sha256))
    throw Error('Supply both a workerd path and SHA-256 digest (binary and sha256, or MOSETTA_WORKERD_BINARY and MOSETTA_WORKERD_SHA256).');
  return { binary: resolve(binary), sha256: sha256.toLowerCase() };
}

async function fileIdentity(path) {
  const file = await stat(path, { bigint: true });
  if (!file.isFile()) throw Error('Expected a regular runtime executable');
  return [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join('/');
}

export async function identity({ binary, guardSha256 }) {
  const id = await fileIdentity(binary);
  return guardSha256 ? id + ':' + await fileIdentity(binary + '.guard') : id;
}

export async function checkBinary(executable) {
  const { binary, sha256, guardSha256 } = executable;
  const before = await identity(executable);
  if (guardSha256) {
    const guard = createHash('sha256');
    for await (const chunk of createReadStream(binary + '.guard')) guard.update(chunk);
    if (guard.digest('hex') !== guardSha256) throw Error('Expected the pinned workerd.guard executable');
  }
  // Reject unmodified workerd even if its own digest was accidentally configured.
  const hash = createHash('sha256');
  const marker = Buffer.from('MOSETTA_CPU_LIMIT request used_us=');
  const startupMarker = Buffer.from('MOSETTA_STARTUP_CPU_MS');
  let tail = Buffer.alloc(0),
    hasMarker = false,
    hasStartup = false;
  for await (const chunk of createReadStream(binary)) {
    hash.update(chunk);
    if (!hasMarker || !hasStartup) {
      const combined = Buffer.concat([tail, chunk]);
      hasMarker ||= combined.includes(marker);
      hasStartup ||= combined.includes(startupMarker);
      tail = combined.subarray(-marker.length);
    }
  }
  if (hash.digest('hex') !== sha256 || !hasMarker || !hasStartup)
    throw Error('Expected the pinned workerd binary with CPU accounting');
  return before;
}
