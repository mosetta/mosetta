import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

// Filesystem adapter, Cache-Control TTL parser, and RFC 9110 weak ETag matcher for FsResponseCache.
export interface IFsResponseCacheFs {
  mkdir(dirPath: string, options?: { readonly recursive?: boolean }): Promise<void>;
  writeFile(filePath: string, data: Uint8Array): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  readFile(filePath: string): Promise<Uint8Array | null>;
  remove(targetPath: string, options?: { readonly recursive?: boolean; readonly force?: boolean }): Promise<void>;
}

const encoder = new TextEncoder();

/** Filesystem used by the Node VPS host. */
export function createDefaultCacheFs(): IFsResponseCacheFs {
  return {
    mkdir: async (path, options) => {
      await mkdir(path, options);
    },
    writeFile,
    rename,
    readFile: async (path) => {
      try {
        return await readFile(path);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
        throw error;
      }
    },
    remove: (path, options) => rm(path, { recursive: options?.recursive, force: options?.force ?? true }),
  };
}

/** Parses positive cache freshness seconds from `s-maxage` or `max-age`; returns 0 if uncacheable. */
export function parseCacheTtlSeconds(headers: Headers): number {
  const control = headers.get('cache-control');
  if (!control) return 0;
  const parts = control.toLowerCase().split(',').map((part) => part.trim());
  if (parts.some((part) => /^(?:private|no-store|no-cache)(?:\s*=|$)/.test(part))) return 0;
  for (const directive of ['s-maxage', 'max-age']) {
    const match = parts.find((part) => part.startsWith(`${directive}=`));
    if (!match) continue;
    const seconds = Number(match.slice(directive.length + 1).trim().replace(/^"|"$/g, ''));
    return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  }
  return 0;
}

function normalizeEtag(tag: string): string {
  return tag.trim().replace(/^W\//, '');
}

/** RFC 9110 weak ETag comparison supporting `*` and comma-separated validator lists. */
export function weakEtagMatches(ifNoneMatch: string, etag: string): boolean {
  const trimmed = ifNoneMatch.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const target = normalizeEtag(etag);
  if (!target.startsWith('"') || !target.endsWith('"')) return false;
  return trimmed.split(',').some((part) => {
    const token = part.trim();
    return token === '*' || normalizeEtag(token) === target;
  });
}

/** Lowercase hex SHA-256 digest of a UTF-8 cache key string. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(input)));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}
