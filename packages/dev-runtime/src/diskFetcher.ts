// Pure Node `node:fs/promises` disk fetcher mirroring workerd's `disk` service 1:1.
// Supports GET/HEAD (file bytes or directory JSON listings), atomic PUT writes, and recursive DELETE.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface IFetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface IDiskFetcherOptions {
  readonly writable?: boolean;
}

interface IDirEntry {
  readonly name: string;
  readonly type: 'file' | 'directory';
}

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_RE = /[\\\u0000-\u001f\u007f]/;
const TMP_PREFIX = '.mosetta-tmp-';

function hasRawTraversal(rawUrl: string): boolean {
  const withoutFragment = rawUrl.split('#', 1)[0];
  const withoutQuery = withoutFragment.split('?', 1)[0];
  const schemeEnd = withoutQuery.indexOf('://');
  const pathStart = schemeEnd >= 0
    ? withoutQuery.indexOf('/', schemeEnd + 3)
    : withoutQuery.indexOf('/');
  if (pathStart < 0) return false;
  const rawPath = withoutQuery.slice(pathStart);
  if (UNSAFE_PATH_RE.test(rawPath)) return true;
  if (rawPath.split('/').some((segment) => segment === '.' || segment === '..')) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  if (UNSAFE_PATH_RE.test(decoded)) return true;
  return decoded.split('/').some((segment) => segment === '.' || segment === '..');
}

function decodeRelPath(rawUrl: string): string | null {
  if (hasRawTraversal(rawUrl)) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(rawUrl).pathname);
  } catch {
    return null;
  }
  if (UNSAFE_PATH_RE.test(pathname)) return null;
  const segments = pathname.split('/');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return null;
  }
  return pathname.replace(/^\/+/, '').replace(/\/+$/, '');
}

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
    return resolvedRoot;
  }
}

async function assertRealPathInside(target: string, resolvedRoot: string): Promise<boolean> {
  const realRoot = await resolveRealRoot(resolvedRoot);
  try {
    const realTarget = await fs.realpath(target);
    return isInsideRoot(realTarget, realRoot);
  } catch {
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
        // Skip broken symlinks.
      }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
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
      const request = input instanceof Request
        ? (init ? new Request(input, init) : input)
        : new Request(input, init);
      const rel = decodeRelPath(request.url);
      if (rel === null) {
        return new Response('bad disk path', { status: 400 });
      }
      const target = rel === '' ? resolvedRoot : path.resolve(resolvedRoot, rel);
      if (!isInsideRoot(target, resolvedRoot)) {
        return new Response('path outside root', { status: 403 });
      }

      const method = request.method.toUpperCase();

      if (method === 'GET' || method === 'HEAD') {
        let stat;
        try {
          stat = await fs.stat(target);
        } catch (error) {
          if (isNotFoundError(error)) return new Response('not found', { status: 404 });
          return new Response('disk read failed', { status: 500 });
        }
        if (!(await assertRealPathInside(target, resolvedRoot))) {
          return new Response('path outside root', { status: 403 });
        }
        if (stat.isDirectory()) {
          const listing = JSON.stringify(await listDirectoryEntries(target));
          const bytes = Buffer.byteLength(listing);
          return new Response(method === 'HEAD' ? null : listing, {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'content-length': String(bytes),
            },
          });
        }
        const headers = {
          'content-type': 'application/octet-stream',
          'content-length': String(stat.size),
          'last-modified': stat.mtime.toUTCString(),
        };
        if (method === 'HEAD') {
          return new Response(null, { status: 200, headers });
        }
        try {
          const data = await fs.readFile(target);
          return new Response(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), {
            status: 200,
            headers,
          });
        } catch (error) {
          if (isNotFoundError(error)) return new Response('not found', { status: 404 });
          return new Response('disk read failed', { status: 500 });
        }
      }

      if (method === 'PUT') {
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

      if (method === 'DELETE') {
        if (!writable) return new Response('disk is read-only', { status: 405 });
        if (rel === '') return new Response('cannot delete root directory', { status: 403 });
        try {
          await fs.lstat(target);
        } catch (error) {
          if (isNotFoundError(error)) return new Response('not found', { status: 404 });
          return new Response('disk delete failed', { status: 500 });
        }
        if (!(await assertRealPathInside(path.dirname(target), resolvedRoot))) {
          return new Response('path outside root', { status: 403 });
        }
        await fs.rm(target, { recursive: true, force: true });
        return new Response(null, { status: 204 });
      }

      return new Response('method not allowed', { status: 405 });
    },
  };
}
