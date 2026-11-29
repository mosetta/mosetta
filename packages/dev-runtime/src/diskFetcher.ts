// Pure Node `node:fs/promises` disk fetcher mirroring workerd's `disk` service 1:1.
// Supports GET/HEAD (file bytes or directory JSON listings), atomic PUT writes, and recursive DELETE.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { decodeRelPath, hasRawTraversal, jsonListingResponse, toRequest } from './fetcherUtils';
import type { IDirEntry } from './fetcherUtils';

export interface IFetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface IDiskFetcherOptions {
  readonly writable?: boolean;
}

const TMP_PREFIX = '.mosetta-tmp-';

function isInsideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function isNotFoundError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function resolveRealRoot(resolvedRoot: string): Promise<string> {
  try {
    return await fs.realpath(resolvedRoot);
  } catch {
    // fallback: root directory may not exist yet before first write.
    return resolvedRoot;
  }
}

async function assertRealPathInside(target: string, resolvedRoot: string): Promise<boolean> {
  const realRoot = await resolveRealRoot(resolvedRoot);
  try {
    const realTarget = await fs.realpath(target);
    return isInsideRoot(realTarget, realRoot);
  } catch {
    // fallback: target may not exist yet; fall back to lexical root containment check.
    return isInsideRoot(target, resolvedRoot);
  }
}

async function listDirectoryEntries(dirPath: string): Promise<IDirEntry[]> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const out: IDirEntry[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(TMP_PREFIX)) continue;
    if (entry.isDirectory()) {
      out.push({ name: entry.name, type: 'directory' });
    } else if (entry.isFile()) {
      out.push({ name: entry.name, type: 'file' });
    } else if (entry.isSymbolicLink()) {
      try {
        const stat = await fs.stat(path.join(dirPath, entry.name));
        out.push({ name: entry.name, type: stat.isDirectory() ? 'directory' : 'file' });
      } catch {
        // safe: skip broken symlinks in directory listings.
      }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function handleDiskRead(target: string, resolvedRoot: string, method: string): Promise<Response> {
  let stat;
  try {
    stat = await fs.stat(target);
  } catch (error) {
    // fallback: translate ENOENT/ENOTDIR to 404 and other fs errors to 500.
    return isNotFoundError(error)
      ? new Response('not found', { status: 404 })
      : new Response('disk read failed', { status: 500 });
  }
  if (!(await assertRealPathInside(target, resolvedRoot))) {
    return new Response('path outside root', { status: 403 });
  }
  if (stat.isDirectory()) {
    return jsonListingResponse(await listDirectoryEntries(target), method);
  }
  const headers = {
    'content-type': 'application/octet-stream',
    'content-length': String(stat.size),
    'last-modified': stat.mtime.toUTCString(),
  };
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  try {
    const data = await fs.readFile(target);
    return new Response(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), { status: 200, headers });
  } catch (error) {
    // fallback: file may have disappeared between stat and read.
    return isNotFoundError(error)
      ? new Response('not found', { status: 404 })
      : new Response('disk read failed', { status: 500 });
  }
}

async function handleDiskPut(
  options: { readonly target: string; readonly resolvedRoot: string; readonly rel: string; readonly request: Request; readonly writable: boolean },
): Promise<Response> {
  const { target, resolvedRoot, rel, request, writable } = options;
  if (!writable) return new Response('disk is read-only', { status: 405 });
  if (rel === '') return new Response('cannot overwrite root directory', { status: 400 });
  const parentDir = path.dirname(target);
  if (!isInsideRoot(parentDir, resolvedRoot)) {
    return new Response('path outside root', { status: 403 });
  }
  const body = new Uint8Array(await request.arrayBuffer());
  await fs.mkdir(parentDir, { recursive: true });
  if (!(await assertRealPathInside(parentDir, resolvedRoot))) {
    return new Response('path outside root', { status: 403 });
  }
  const tmpPath = path.join(parentDir, `${TMP_PREFIX}${process.pid}-${crypto.randomUUID()}`);
  try {
    await fs.writeFile(tmpPath, body);
    await fs.rename(tmpPath, target);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return new Response(null, { status: 200 });
}

async function handleDiskDelete(
  options: { readonly target: string; readonly resolvedRoot: string; readonly rel: string; readonly writable: boolean },
): Promise<Response> {
  const { target, resolvedRoot, rel, writable } = options;
  if (!writable) return new Response('disk is read-only', { status: 405 });
  if (rel === '') return new Response('cannot delete root directory', { status: 403 });
  try {
    await fs.lstat(target);
  } catch (error) {
    // fallback: translate ENOENT/ENOTDIR to 404 and other fs errors to 500.
    return isNotFoundError(error)
      ? new Response('not found', { status: 404 })
      : new Response('disk delete failed', { status: 500 });
  }
  if (!(await assertRealPathInside(path.dirname(target), resolvedRoot))) {
    return new Response('path outside root', { status: 403 });
  }
  await fs.rm(target, { recursive: true, force: true });
  return new Response(null, { status: 204 });
}

/**
 * Creates a Fetcher rooted strictly inside `rootDir`.
 *
 * - `GET` / `HEAD` on a file returns `200` with `application/octet-stream`, `content-length`,
 *   and `last-modified` (matching workerd's `disk` service so callers distinguish files from dirs).
 * - `GET` / `HEAD` on a directory returns `200` with `application/json` array `[{ name, type }]`.
 * - `PUT` (when `writable: true`) creates parent dirs and writes atomically via temp file + rename.
 * - `DELETE` (when `writable: true`) removes files and directories recursively (`204`, or `404` if missing).
 */
export function createDiskFetcher(rootDir: string, options: IDiskFetcherOptions = {}): IFetcher {
  const writable = options.writable ?? false;
  const resolvedRoot = path.resolve(rootDir);

  return {
    async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
      if (typeof input === 'string' && hasRawTraversal(input)) {
        return new Response('bad disk path', { status: 400 });
      }
      const request = toRequest(input, init);
      const rel = decodeRelPath(request.url);
      if (rel === null) return new Response('bad disk path', { status: 400 });
      const target = rel === '' ? resolvedRoot : path.resolve(resolvedRoot, rel);
      if (!isInsideRoot(target, resolvedRoot)) {
        return new Response('path outside root', { status: 403 });
      }
      const method = request.method.toUpperCase();
      if (method === 'GET' || method === 'HEAD') return handleDiskRead(target, resolvedRoot, method);
      if (method === 'PUT') return handleDiskPut({ target, resolvedRoot, rel, request, writable });
      if (method === 'DELETE') return handleDiskDelete({ target, resolvedRoot, rel, writable });
      return new Response('method not allowed', { status: 405 });
    },
  };
}
