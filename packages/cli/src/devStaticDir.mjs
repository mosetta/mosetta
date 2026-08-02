import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * The directory workerd's `disk` service reads, plus the dev-build status.
 *
 *   <dir>/current/…    ← artifacts being served right now
 *   <dir>/next/…       ← the next build while it is being written
 *   <dir>/lock         ← exists while a rebuild is in progress (the worker polls it)
 *   <dir>/dev.json     ← status: whether the build succeeded, build and typecheck errors
 *
 * WRITES ARE ALL-OR-NOTHING. A new build is written into `next`, and only once fully assembled
 * the directories swap via two `rename`s (metadata operations, instant). A failed or interrupted
 * build leaves no half-written tree: the previous one keeps being served.
 *
 * Unchanged files move over as HARD LINKS from the current tree — on APFS/ext4 that is metadata,
 * no disk rewrite. With the artifact cache, editing one file = one real write; the other 165 are
 * links. Side effect: a link keeps the old mtime, so the worker-synthesized ETag of unchanged
 * artifacts stays the same and 304 keeps working.
 *
 * The lock is released GUARANTEED — the caller does it in `finally` (see dev.mjs): dev must not
 * hang because of a failed build, and waiting out the worker's five-second timeout is pointless.
 */

const hashOf = (bytes) => crypto.createHash('sha1').update(bytes).digest('hex');

export function createStaticDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = path.join(dir, 'lock');
  const statusFile = path.join(dir, 'dev.json');
  const currentDir = path.join(dir, 'current');
  const nextDir = path.join(dir, 'next');
  const oldDir = path.join(dir, 'old');
  let hashes = new Map(); // path → sha1 of the current tree (for hard links)
  let reloads = 0;
  let status = { ok: true, build: null, typescript: null };

  const writeStatus = () => {
    // `stamp` is a fingerprint of the error TEXT: the overlay uses it to remember it was
    // dismissed on this exact problem, and shows up again when the problem changes
    const ok = !status.build && !status.typescript;
    const stamp = ok ? '' : hashOf(`${status.build ?? ''}\u0000${status.typescript ?? ''}`).slice(0, 12);
    const body = JSON.stringify({ ...status, ok, stamp }, null, 2);
    const tmp = `${statusFile}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, statusFile); // a reader must never see half a file
  };
  writeStatus();

  return {
    dir,

    /** node takes the lock and node releases it — the worker only polls the file */
    lock() {
      fs.writeFileSync(lockFile, String(Date.now()));
    },

    unlock() {
      fs.rmSync(lockFile, { force: true });
    },

    /**
     * Reload counter: bumped ONLY on code edits. The worker holds the SSE connections and
     * watches this file — no back channel from node is needed (content edits come from the
     * editor itself, and a reload would kill its session).
     */
    bumpReload() {
      reloads += 1;
      fs.writeFileSync(path.join(dir, 'reload'), String(reloads));
    },

    /** build/typecheck error (or its absence) goes to dev.json, where the overlay picks it up */
    report(section, message) {
      status = { ...status, [section]: message || null };
      writeStatus();
    },

    /** files: Map(path → string|bytes) — the build artifact tree as-is */
    publish(files) {
      fs.rmSync(nextDir, { recursive: true, force: true });
      const nextHashes = new Map();
      let written = 0;
      let linked = 0;

      for (const [rel, content] of files) {
        const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
        const hash = hashOf(bytes);
        nextHashes.set(rel, hash);
        const target = path.join(nextDir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (hashes.get(rel) === hash) {
          try {
            fs.linkSync(path.join(currentDir, rel), target);
            linked += 1;
            continue;
          } catch { /* link failed (race, foreign FS) — just write the file */ }
        }
        fs.writeFileSync(target, bytes);
        written += 1;
      }

      // the swap is the LAST action: before it the whole previous tree is served, after — the new one
      if (fs.existsSync(currentDir)) fs.renameSync(currentDir, oldDir);
      fs.renameSync(nextDir, currentDir);
      fs.rmSync(oldDir, { recursive: true, force: true });
      hashes = nextHashes;
      return { written, linked };
    },
  };
}
