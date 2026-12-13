import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DevArchiveError } from './devArchiveError';

export function ensureDevProfileDirectory(directory: string): void {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!fs.lstatSync(directory).isDirectory()) throw new DevArchiveError(`Not a local profile directory: ${directory}`);
}

function writerRecord(file: string): { id: string; pid: number; childPid?: number } {
  if (!fs.lstatSync(file).isFile()) throw new DevArchiveError(`Invalid local profile writer lock: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as { id: string; pid: number; childPid?: number };
}

function clearStaleWriter(file: string): void {
  const previous = writerRecord(file);
  if (typeof previous.id !== 'string' || !Number.isSafeInteger(previous.pid) || previous.pid <= 0) {
    throw new DevArchiveError(`Invalid local profile writer lock: ${file}`);
  }
  for (const pid of [previous.pid, previous.childPid]) {
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
      throw new DevArchiveError('This content root already has a managed dev writer');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  if (writerRecord(file).id === previous.id) fs.unlinkSync(file);
}

/** Serializes local dev and archive installation for one content root. */
export function acquireDevProfileWriter(root: string): { directory: string; release: () => void } {
  const local = path.join(root, '.mosetta');
  const directory = path.join(local, 'content-profile');
  ensureDevProfileDirectory(local);
  ensureDevProfileDirectory(directory);
  fs.chmodSync(directory, 0o700);
  const file = path.join(directory, 'writer.lock');
  const id = crypto.randomUUID();
  let lock: number;
  try {
    lock = fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    clearStaleWriter(file);
    lock = fs.openSync(file, 'wx', 0o600);
  }
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, id }));
  } catch (error) {
    fs.unlinkSync(file);
    throw error;
  } finally {
    fs.closeSync(lock);
  }
  return {
    directory,
    release() {
      try {
        if (writerRecord(file).id === id) fs.unlinkSync(file);
      } catch {
        // safe: another process never loses its lock when this process shuts down.
      }
    },
  };
}
