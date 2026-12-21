import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const fence = '.mosetta-fenced';
const scratch = '.mosetta-transfer-tmp';
export const completed = '.mosetta-transfer-complete';
export const usedId = id => '.mosetta-transfer-used-' + id;

export async function sync(path) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}

function regular(stat) {
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsupported or linked SQL transfer file');
}

export async function marker(path, name = fence) {
  const file = join(path, name);
  const stat = await lstat(file);
  regular(stat);
  if (stat.size > 256) throw new Error('Invalid SQL transfer marker');
  return readFile(file, 'utf8');
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

// No filesystem-specific metadata. Empty directories, names, types and all
// regular file bytes are significant, including hidden files and journals.
async function inventory(root, dir = '', entries = []) {
  for (const name of (await readdir(join(root, dir))).sort()) {
    if (!dir && name === fence) continue;
    if (name === '.sentinel') throw new Error('SQL transfer requires clean shutdown');
    if (name === scratch || name === completed || name.includes('\uFFFD')) throw new Error('Unsupported SQL transfer path');
    const key = join(dir, name);
    const file = join(root, key);
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      entries.push([key, 'directory']);
      await inventory(root, key, entries);
    } else {
      regular(stat);
      entries.push([key, 'file', stat.size, await hashFile(file)]);
    }
  }
  return entries;
}

export async function manifest(path, id) {
  if (await marker(path, '.mosetta-role') !== 'primary\n') throw new Error('Expected a SQL primary');
  const entries = await inventory(path);
  if (entries.some(([name]) => name === usedId(id))) throw new Error('SQL transfer ID already consumed');
  if (!entries.some(([name, type]) => name.startsWith('metastore/') && type === 'file')) {
    throw new Error('Missing SQL metastore');
  }
  const digest = createHash('sha256').update(JSON.stringify(['mosetta-sql-v1', id, entries])).digest('hex');
  return { entries, digest };
}

export async function verify(path, id, digest) {
  const tree = await manifest(path, id);
  if (tree.digest !== digest) throw new Error('SQL transfer digest mismatch');
  return tree.entries;
}

async function discardScratch(path) {
  try {
    regular(await lstat(path));
    await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Only installed files from an interrupted attempt may already be present.
// The receiver's directory lock and persistent fence cover the entire copy.
export async function install(source, target, entries) {
  const tmp = join(target, scratch);
  await discardScratch(tmp);
  const expected = new Map(entries.map(entry => [entry[0], JSON.stringify(entry)]));
  for (const entry of await inventory(target)) {
    if (expected.get(entry[0]) !== JSON.stringify(entry)) throw new Error('Unexpected SQL transfer destination contents');
    expected.delete(entry[0]);
  }
  const dirs = [target];
  for (const [name, type] of entries) {
    const file = join(target, name);
    if (type === 'directory') {
      if (expected.has(name)) await mkdir(file, { mode: 0o700 });
      dirs.push(file);
    } else if (expected.has(name)) {
      await copyFile(join(source, name), tmp, constants.COPYFILE_EXCL);
      await sync(tmp);
      await rename(tmp, file);
    }
  }
  for (const dir of dirs.reverse()) await sync(dir);
}
