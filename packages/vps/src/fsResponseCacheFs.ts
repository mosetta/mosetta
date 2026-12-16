// Filesystem adapter, Cache-Control TTL parser, and RFC 9110 weak ETag matcher for FsResponseCache.
export interface IFsResponseCacheFs {
  mkdir(dirPath: string, options?: { readonly recursive?: boolean }): Promise<void>;
  writeFile(filePath: string, data: Uint8Array): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  readFile(filePath: string): Promise<Uint8Array | null>;
  remove(targetPath: string, options?: { readonly recursive?: boolean; readonly force?: boolean }): Promise<void>;
}

interface IDenoFsLike {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
}

const encoder = new TextEncoder();

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; name?: unknown };
  return record.code === 'ENOENT' || record.name === 'NotFound';
}

function createDenoCacheFs(deno: IDenoFsLike): IFsResponseCacheFs {
  return {
    mkdir: (dirPath, options) => deno.mkdir(dirPath, options),
    writeFile: (filePath, data) => deno.writeFile(filePath, data),
    rename: (oldPath, newPath) => deno.rename(oldPath, newPath),
    readFile: async (filePath) => {
      try {
        return await deno.readFile(filePath);
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },
    remove: async (targetPath, options) => {
      try {
        await deno.remove(targetPath, { recursive: options?.recursive });
      } catch (error) {
        if (!options?.force && !isNotFoundError(error)) throw error;
      }
    },
  };
}

function createNodeCacheFs(): IFsResponseCacheFs {
  let nodeFsPromise: Promise<typeof import('node:fs/promises')> | null = null;
  const nodeFs = (): Promise<typeof import('node:fs/promises')> => {
    nodeFsPromise ??= import('node:fs/promises');
    return nodeFsPromise;
  };
  return {
    mkdir: async (dirPath, options) => {
      await (await nodeFs()).mkdir(dirPath, options);
    },
    writeFile: async (filePath, data) => {
      await (await nodeFs()).writeFile(filePath, data);
    },
    rename: async (oldPath, newPath) => {
      await (await nodeFs()).rename(oldPath, newPath);
    },
    readFile: async (filePath) => {
      try {
        return new Uint8Array(await (await nodeFs()).readFile(filePath));
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },
    remove: async (targetPath, options) => {
      await (await nodeFs()).rm(targetPath, { recursive: options?.recursive, force: options?.force ?? true });
    },
  };
}

/** Creates the runtime-native filesystem adapter (`Deno` in supabase/edge-runtime, `node:fs/promises` in Node). */
export function createDefaultCacheFs(): IFsResponseCacheFs {
  const deno = (globalThis as { readonly Deno?: IDenoFsLike }).Deno;
  return deno ? createDenoCacheFs(deno) : createNodeCacheFs();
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
