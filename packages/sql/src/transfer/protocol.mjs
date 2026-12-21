import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { loadBinding } from '../host/binary.mjs';
import { completed, fence, install, manifest, marker, sync, usedId, verify } from './tree.mjs';

const validId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function binding({ binary = process.env.MOSETTA_SQL_BINARY, sha256 = process.env.MOSETTA_SQL_SHA256 }) {
  const api = loadBinding(binary, sha256);
  if (typeof api.fence !== 'function' || typeof api.lockTransfer !== 'function') {
    throw new Error('This SQL binding does not support transfers');
  }
  return api;
}

async function directory(path, existing = false) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw new TypeError('Expected a SQL directory');
  const absolute = resolve(path);
  if (!basename(absolute)) throw new Error('Invalid SQL transfer directory');
  if (!existing) return join(await realpath(dirname(absolute)), basename(absolute));
  if (!(await lstat(absolute)).isDirectory()) throw new Error('Expected a real SQL transfer directory');
  return realpath(absolute);
}

function distinct(a, b) {
  if (a === b || a.startsWith(b + sep) || b.startsWith(a + sep)) {
    throw new Error('Use separate non-nested SQL transfer directories');
  }
}

async function locked(api, path, operation) {
  const fd = api.lockTransfer(path);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const target = await lstat(path, { bigint: true });
    if (!target.isDirectory() || stat.dev !== target.dev || stat.ino !== target.ino) {
      throw new Error('SQL transfer directory changed');
    }
    return await operation(stat);
  } finally { closeSync(fd); }
}

async function reserve(api, path, makeMarker) {
  await mkdir(path, { mode: 0o700 });
  await locked(api, path, async stat => {
    if ((await readdir(path)).length) throw new Error('SQL reservation is no longer empty');
    await writeFile(join(path, fence), makeMarker(stat), { flag: 'wx', mode: 0o600, flush: true });
    await sync(path);
    await sync(dirname(path));
  });
}

// Bind the one-use receipt to this directory. Copying it to another inode
// must not permit a second activation of the same offline bundle.
function receipt(id, stat) {
  return `receive:${id}:${stat.dev}:${stat.ino}`;
}

export async function prepareTransfer(options = {}) {
  const path = await directory(options.path);
  const id = randomUUID();
  await reserve(binding(options), path, stat => receipt(id, stat));
  return id;
}

export async function exportTransfer(options = {}) {
  const { id } = options;
  if (typeof id !== 'string' || !validId.test(id)) throw new TypeError('Invalid SQL transfer ID');
  const source = await directory(options.path, true);
  const output = await directory(options.output);
  distinct(source, output);
  const api = binding(options);
  await reserve(api, output, () => 'incomplete');
  return locked(api, output, async () => {
    // Preflight under the same advisory lock as start(). A failed copy does
    // not retire the primary, and cannot be accepted by activateTransfer.
    const digest = await locked(api, source, async () => {
      const tree = await manifest(source, id);
      await install(source, output, tree.entries);
      await verify(output, id, tree.digest);
      return tree.digest;
    });

    // fence() independently acquires the native lock. Re-verify the source
    // after fencing in case another writer ran between the two acquisitions.
    api.fence(source, id);
    await locked(api, source, async () => {
      if (await marker(source) !== id) throw new Error('SQL primary was not fenced');
      await verify(source, id, digest);
    });
    const ready = join(output, completed);
    await writeFile(ready, 'bundle:' + id, { flag: 'wx', mode: 0o600, flush: true });
    await rename(ready, join(output, fence));
    await sync(output);
    return digest;
  });
}

export async function activateTransfer(options = {}) {
  const { digest } = options;
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new TypeError('Invalid SQL transfer digest');
  const target = await directory(options.path, true);
  const input = await directory(options.input, true);
  distinct(target, input);
  const api = binding(options);
  await locked(api, input, () => locked(api, target, async stat => {
    const token = await marker(input);
    const id = token.slice('bundle:'.length);
    if (!token.startsWith('bundle:') || !validId.test(id) || await marker(target) !== receipt(id, stat)) {
      throw new Error('SQL transfer does not match this reserved destination');
    }
    const entries = await verify(input, id, digest);
    await install(input, target, entries);
    await verify(target, id, digest);
    // This is the only activation point. The source and exported copy remain
    // permanently fenced. A second attempt can never replace an active root.
    // The atomic rename also carries the consumed ID into all future handoffs.
    await rename(join(target, fence), join(target, usedId(id)));
    await sync(target);
  }));
}
