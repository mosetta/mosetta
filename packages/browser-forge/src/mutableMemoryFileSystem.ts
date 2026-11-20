import { path } from './nodeApiBrowser';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface IDirEntry {
  readonly name: string;
  readonly isDirectory: boolean;
}

/**
 * Normalize an absolute virtual path and drop any trailing slash (except root `/`).
 * Prevents directory lookup mismatches when TypeScript resolves relative `./` imports.
 */
export function normalizeVirtualPath(filePath: string): string {
  const normalized = path.normalize(filePath);
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function enoent(message: string): Error {
  const err = new Error(`ENOENT: ${message}`) as Error & { code: string };
  err.code = 'ENOENT';
  return err;
}

/**
 * Mutable in-memory implementation of `@mosetta/build`'s FileSystem port.
 * Tracks monotonic per-file version stamps (`mtimeMs`) so both `ArtifactCache` and
 * `ts.LanguageService` invalidate only the edited file's dependency graph.
 */
export class MutableMemoryFileSystem {
  readonly files = new Map<string, Uint8Array>();

  readonly children = new Map<string, Map<string, boolean>>();

  private readonly mtimes = new Map<string, number>();

  private readonly textCache = new Map<string, string>();

  private clock = 1;

  set(file: string, bytes: Uint8Array): number {
    const normalized = normalizeVirtualPath(file);
    this.files.set(normalized, bytes);
    this.textCache.delete(normalized);
    const stamp = ++this.clock;
    this.mtimes.set(normalized, stamp);
    this.indexAncestors(normalized);
    return stamp;
  }

  writeText(file: string, text: string): number {
    const normalized = normalizeVirtualPath(file);
    const bytes = encoder.encode(text);
    this.files.set(normalized, bytes);
    this.textCache.set(normalized, text);
    const stamp = ++this.clock;
    this.mtimes.set(normalized, stamp);
    this.indexAncestors(normalized);
    return stamp;
  }

  readText(file: string): string | undefined {
    const normalized = normalizeVirtualPath(file);
    const cached = this.textCache.get(normalized);
    if (cached !== undefined) return cached;
    const bytes = this.files.get(normalized);
    if (bytes === undefined) return undefined;
    const text = decoder.decode(bytes);
    this.textCache.set(normalized, text);
    return text;
  }

  readFile(file: string): Uint8Array;
  readFile(file: string, encoding: 'utf8'): string;
  readFile(file: string, encoding?: 'utf8' | null): Uint8Array | string {
    const normalized = normalizeVirtualPath(file);
    if (encoding) {
      const text = this.readText(normalized);
      if (text !== undefined) return text;
    }
    const bytes = this.files.get(normalized);
    if (bytes === undefined) throw enoent(normalized);
    return encoding ? decoder.decode(bytes) : bytes;
  }

  readJson(file: string): unknown {
    return JSON.parse(this.readFile(file, 'utf8'));
  }

  exists(file: string): boolean {
    const normalized = normalizeVirtualPath(file);
    return this.files.has(normalized) || this.children.has(normalized);
  }

  readDir(dir: string): IDirEntry[] {
    const normalized = normalizeVirtualPath(dir);
    const listing = this.children.get(normalized);
    if (!listing) throw enoent(`${normalized} is not a directory`);
    return [...listing].map(([name, isDirectory]) => ({ name, isDirectory }));
  }

  isDirectory(dir: string): boolean {
    return this.children.has(normalizeVirtualPath(dir));
  }

  realPath(file: string): string {
    const normalized = normalizeVirtualPath(file);
    if (!this.exists(normalized)) throw enoent(normalized);
    return normalized;
  }

  mtimeMs(file: string): number | null {
    return this.mtimes.get(normalizeVirtualPath(file)) ?? null;
  }

  versionOf(file: string): string {
    const stamp = this.mtimes.get(normalizeVirtualPath(file));
    return stamp === undefined ? '0' : String(stamp);
  }

  removeFile(file: string): boolean {
    const normalized = normalizeVirtualPath(file);
    if (!this.files.has(normalized)) return false;
    this.files.delete(normalized);
    this.mtimes.delete(normalized);
    this.textCache.delete(normalized);
    const dir = path.dirname(normalized);
    const name = path.basename(normalized);
    const listing = this.children.get(dir);
    if (listing) listing.delete(name);
    return true;
  }

  listFiles(prefix = '/'): string[] {
    const normPrefix = prefix === '/' ? '/' : `${normalizeVirtualPath(prefix)}/`;
    const result: string[] = [];
    for (const key of this.files.keys()) {
      if (prefix === '/' || key.startsWith(normPrefix)) result.push(key);
    }
    return result;
  }

  /** Replace all files under a directory prefix cleanly (e.g., syncing a palette snapshot). */
  syncPrefix(prefix: string, nextFiles: Readonly<Record<string, string>>): {
    readonly added: readonly string[];
    readonly updated: readonly string[];
    readonly removed: readonly string[];
  } {
    const base = normalizeVirtualPath(prefix);
    const wanted = new Map<string, string>();
    for (const [rel, text] of Object.entries(nextFiles)) {
      const abs = normalizeVirtualPath(path.join(base, rel));
      wanted.set(abs, text);
    }
    const added: string[] = [];
    const updated: string[] = [];
    const removed: string[] = [];

    for (const existing of this.listFiles(base)) {
      if (existing.startsWith(`${base}/node_modules/`)) continue;
      if (!wanted.has(existing)) {
        this.removeFile(existing);
        removed.push(existing);
      }
    }
    for (const [abs, text] of wanted) {
      const prev = this.readText(abs);
      if (prev === undefined) {
        this.writeText(abs, text);
        added.push(abs);
      } else if (prev !== text) {
        this.writeText(abs, text);
        updated.push(abs);
      }
    }
    return { added, updated, removed };
  }

  private indexAncestors(normalized: string): void {
    let name = path.basename(normalized);
    let dir = path.dirname(normalized);
    let isDir = false;
    for (;;) {
      let listing = this.children.get(dir);
      if (!listing) {
        listing = new Map<string, boolean>();
        this.children.set(dir, listing);
      }
      const known = listing.has(name);
      listing.set(name, (listing.get(name) ?? false) || isDir);
      if (known) break;
      name = path.basename(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
      isDir = true;
    }
  }
}
