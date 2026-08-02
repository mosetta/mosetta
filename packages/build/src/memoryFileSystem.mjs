import { path } from './nodeApi.mjs';
import { FileSystem } from './fileSystem.mjs';

/**
 * IN-MEMORY file port (build-action): the unpacked build body — a "path → bytes" map plus a
 * directory index derived on insertion. Case is EXACT (unlike macOS — the `isDirectory` lesson:
 * the port's answers are self-sufficient, nothing to derive). `realPath` is identity (symlinks
 * do not exist in the plan), `mtimeMs` is null (freshness caches have nothing to validate: the
 * plan is immutable).
 */
export class MemoryFileSystem extends FileSystem {
  constructor() {
    super();
    this.files = new Map(); // absolute path -> Uint8Array
    this.children = new Map(); // directory -> Map(name -> isDirectory)
  }

  set(file, bytes) {
    this.files.set(file, bytes);
    let name = path.basename(file);
    let dir = path.dirname(file);
    let isDir = false;
    for (;;) {
      let listing = this.children.get(dir);
      if (!listing) {
        listing = new Map();
        this.children.set(dir, listing);
      }
      const known = listing.has(name);
      listing.set(name, listing.get(name) || isDir);
      if (known) break;
      name = path.basename(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
      isDir = true;
    }
  }

  readFile(file, encoding = null) {
    const bytes = this.files.get(file);
    if (bytes === undefined) {
      const e = new Error(`ENOENT: ${file}`);
      e.code = 'ENOENT';
      throw e;
    }
    return encoding ? new TextDecoder().decode(bytes) : bytes;
  }

  exists(file) {
    return this.files.has(file) || this.children.has(file);
  }

  readDir(dir) {
    const listing = this.children.get(dir);
    if (!listing) {
      const e = new Error(`ENOENT: ${dir} is not a directory`);
      e.code = 'ENOENT';
      throw e;
    }
    return [...listing].map(([name, isDirectory]) => ({ name, isDirectory }));
  }

  isDirectory(dir) {
    return this.children.has(dir);
  }

  realPath(file) {
    if (!this.exists(file)) {
      const e = new Error(`ENOENT: ${file}`);
      e.code = 'ENOENT';
      throw e;
    }
    return file;
  }

  mtimeMs() {
    return null;
  }

}
