/**
 * Artifact cache ACROSS build iterations (dev server).
 *
 * The artifact model could not fit this better: every artifact is built by its own graph, is
 * self-contained and links at runtime by name — so editing one file must rebuild only the
 * artifacts whose graphs include it, not all 44. Before the cache, every save in dev rebuilt
 * EVERYTHING, including dependency artifacts whose sources live in node_modules and could not
 * have changed.
 *
 * The validity key is the mtime of the artifact's source graph (`watchFiles`, collected by the
 * port plugins). Such a key behaves correctly in a monorepo by itself — both ours and a
 * consumer's: graph paths are dereferenced (`realPath`), so a workspace package is seen as the
 * real file (`packages/react/src/...`), not a symlink inside node_modules, and editing it
 * honestly invalidates everyone who pulled it in. A missing file yields `-1` — also a
 * divergence, also a rebuild.
 *
 * What graph mtime does NOT catch is whatever changes the build as a whole rather than through
 * files: mode, `mosetta.build.mjs` hooks, the package catalog (a reinstall/`pnpm add` changes
 * resolution while sources do not) and the composition inputs (`mosetta.json`, the roots'
 * `package.json`, `config.json`). That is the "epoch": changing it wipes the cache entirely.
 * Cheaper and more reliable than weaving all of that into every key.
 *
 * The cache is SUPPLIED FROM OUTSIDE (the build has no environment defaults) — the long-lived
 * dev server creates it. A one-shot prod build passes no cache: every build there is the first
 * and the last.
 */

export const mtimeStamp = (fileSystem, files) =>
  files.map((f) => `${f}:${fileSystem.mtimeMs(f) ?? -1}`).join('|');

export class ArtifactCache {
  #fileSystem;
  #entries = new Map(); // key -> { value, files, stamp }
  #epoch = null;

  constructor(fileSystem) {
    this.#fileSystem = fileSystem;
    this.hits = 0;
    this.misses = 0;
  }

  /**
   * Declare the build epoch. If it changed, the whole cache is invalid.
   */
  epoch(stamp) {
    if (stamp === this.#epoch) return;
    this.#epoch = stamp;
    this.#entries.clear();
  }

  /**
   * Serve the artifact from cache if no file of its graph changed; otherwise build and remember.
   * `filesOf` — how to extract the graph from the result (default `watchFiles`).
   */
  async memo(key, produce, filesOf = (v) => v.watchFiles ?? []) {
    const hit = this.#entries.get(key);
    if (hit && mtimeStamp(this.#fileSystem, hit.files) === hit.stamp) {
      this.hits++;
      return hit.value;
    }
    const value = await produce();
    const files = [...new Set(filesOf(value))];
    this.#entries.set(key, { value, files, stamp: mtimeStamp(this.#fileSystem, files) });
    this.misses++;
    return value;
  }

  /**
   * Counters for the LAST iteration — the dev server prints them to the log so that "only what
   * changed got rebuilt" is visible, not assumed.
   */
  take() {
    const stats = { hits: this.hits, misses: this.misses, size: this.#entries.size };
    this.hits = 0;
    this.misses = 0;
    return stats;
  }
}
