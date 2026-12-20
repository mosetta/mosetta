import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const valid = digest => /^[a-f0-9]{64}$/i.test(digest ?? '');
const home = () => join(homedir(), '.mosetta', 'native', process.platform + '-' + process.arch);

export function installedExecutor(env = process.env, dir = home()) {
  const { MOSETTA_WORKERD_BINARY: binary, MOSETTA_WORKERD_SHA256: digest } = env;
  if (binary !== undefined || digest !== undefined) {
    if (!binary || !isAbsolute(binary) || !valid(digest))
      throw Error('Provide MOSETTA_WORKERD_BINARY (absolute path) and MOSETTA_WORKERD_SHA256 together');
    return { binary, sha256: digest.toLowerCase() };
  }
  let sha256;
  try { sha256 = readFileSync(join(dir, 'current'), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!valid(sha256)) throw Error('Run mosetta-install-workerd or set MOSETTA_WORKERD_BINARY and MOSETTA_WORKERD_SHA256');
  return { binary: join(dir, sha256, 'workerd'), sha256 };
}

async function verifiedCopy(source, dest, digest) {
  if (!valid(digest)) throw Error('A trusted SHA-256 digest is required for each executable');
  await copyFile(source, dest);
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(dest)) hash.update(bytes);
  if (hash.digest('hex') !== digest.toLowerCase()) throw Error('Executor checksum mismatch');
  await chmod(dest, 0o500);
}

export async function installExecutor(source, digest, guardDigest, dir = home()) {
  if (!source || !valid(digest)) throw Error('Usage: mosetta-install-workerd DIRECTORY WORKERD_SHA256 [LINUX_GUARD_SHA256]');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(dir, 'install-'));
  const sha = digest.toLowerCase();
  try {
    const files = join(temp, 'files');
    await mkdir(files);
    await verifiedCopy(join(source, 'workerd'), join(files, 'workerd'), sha);
    if (process.platform === 'linux') await verifiedCopy(join(source, 'workerd.guard'), join(files, 'workerd.guard'), guardDigest);
    // Select only a complete installation. A repeated installation can reuse
    // an identical build, including the same Linux parent-death helper.
    try { await rename(files, join(dir, sha)); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      await verifiedCopy(join(dir, sha, 'workerd'), join(temp, 'existing'), sha);
      if (process.platform === 'linux') await verifiedCopy(join(dir, sha, 'workerd.guard'), join(temp, 'guard'), guardDigest);
    }
    await writeFile(join(temp, 'current'), sha);
    await rename(join(temp, 'current'), join(dir, 'current'));
  } finally { await rm(temp, { recursive: true, force: true }); }
}
