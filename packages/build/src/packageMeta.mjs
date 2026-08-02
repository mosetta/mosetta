import { path } from './nodeApi.mjs';

// Metadata of the package owning a file — free functions OVER the port (like probeFile):
// a pure upward walk over files that needs no second implementation, so it is neither a port
// method nor a resolver method but logic shared by both.

const MAX_WALK_UP = 50;

/** Directory of the nearest package.json upwards, or null. */
export function packageDirOf(fileSystem, file) {
  let dir = path.dirname(file);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    if (fileSystem.exists(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Version from the nearest package.json upwards ('0.0.0' when not found). */
export function packageVersionOf(fileSystem, file) {
  let dir = path.dirname(file);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    const pj = path.join(dir, 'package.json');
    if (fileSystem.exists(pj)) {
      try {
        const v = fileSystem.readJson(pj).version;
        if (v) return v;
      } catch { /* ignore malformed */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '0.0.0';
}
