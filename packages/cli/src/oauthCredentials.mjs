import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const fail = () => new Error('login: the previous token operation has an unknown outcome; run mosetta logout, then mosetta login');
export const credentialPath = (dir, installation) => path.join(dir, 'oauth-v1', createHash('sha256').update(installation).digest('hex') + '.json');

export const cloudApiOrigins = {
  'https://platform.mosetta.org': 'https://api.mosetta.org',
  'https://platform.mosetta.dev': 'https://api.mosetta.dev',
};

function directory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('login: credential directory is not a private directory');
  fs.chmodSync(dir, 0o700);
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function readCredential(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || process.getuid && stat.uid !== process.getuid()) throw new Error('login: credential file must be readable only by its owner');
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || ![1, 2].includes(value.version) || typeof value !== 'object' || Array.isArray(value)) throw new Error('login: invalid OAuth credential file');
    if (value.version === 1 && Array.isArray(value.destinations)) {
      // Old records mixed personal choices with destinations supplied by the working directory.
      const cloudApi = cloudApiOrigins[value.installation];
      const trusted = cloudApi ? [value.installation, cloudApi] : [value.issuer];
      return { ...value, destinations: value.destinations.filter((origin) => trusted.includes(origin)) };
    }
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** A durable rename commits a complete generation; both the file and its directory are fsynced. */
export function writeCredential(file, value) {
  const dir = path.dirname(file);
  directory(dir);
  const temporary = file + '.' + randomBytes(16).toString('hex') + '.tmp';
  let fd;
  try {
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, JSON.stringify(value) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
    syncDirectory(dir);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** No stale lock is silently stolen: a stopped refresh may already have rotated on Root. */
export async function withCredentialLock(file, work, { sleep = pause, attempts = 200 } = {}) {
  directory(path.dirname(file));
  const lock = file + '.lock';
  let fd;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await sleep(50);
    }
  }
  if (fd === undefined) throw new Error('login: another process holds this credential; wait for it or run logout after it stops');
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }) + '\n'); fs.fsyncSync(fd); syncDirectory(path.dirname(file));
    return await work();
  } finally {
    fs.closeSync(fd); fs.unlinkSync(lock); syncDirectory(path.dirname(file));
  }
}

/** Explicit local logout can clear a stopped operation; it never retries its refresh. */
export async function forgetCredential(file) {
  const lock = file + '.lock';
  if (fs.existsSync(lock)) {
    const stat = fs.lstatSync(lock);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || process.getuid && stat.uid !== process.getuid()) throw new Error('logout: invalid credential lock');
    const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) throw new Error('logout: invalid credential lock owner');
    try { process.kill(owner.pid, 0); throw new Error('logout: another process is still using this login'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    fs.unlinkSync(lock);
  }
  return withCredentialLock(file, () => {
    try { fs.unlinkSync(file); syncDirectory(path.dirname(file)); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
}

export function requireReady(record) {
  if (record?.state === 'uncertain') throw fail();
}
