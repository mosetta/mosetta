import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Closed-dev keys. There is no "open mode": keys always exist — dev itself gets them for free
 * (this module generates and seeds them), so there is no reason to weaken the model.
 *
 * Two pairs: READ (distributable — handed to the tunnel consumer and shipped into the isolate
 * projection) and WRITE (never leaves the machine; enters an isolate only via a
 * `contentWriters` grant). Keys live in `.distrojs/devKeys.json` at the app root and survive
 * restarts — the tunnel consumer never needs re-keying. The directory must be in `.gitignore` —
 * the secret must not reach the repository; the CLI warns about it.
 */
export function loadDevKeys(appRoot, log) {
  const dir = path.join(appRoot, '.distrojs');
  const file = path.join(dir, 'devKeys.json');
  let keys = null;
  try {
    keys = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* missing or corrupt file — regenerated below */ }
  if (!keys?.read?.accessKeyId || !keys?.read?.secretAccessKey || !keys?.write?.accessKeyId || !keys?.write?.secretAccessKey) {
    const pair = (prefix) => ({
      accessKeyId: `${prefix}${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      secretAccessKey: crypto.randomBytes(32).toString('hex'),
    });
    keys = { read: pair('DEVR'), write: pair('DEVW') };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(keys, null, 2));
  }
  if (!isGitignored(appRoot) && log) log(`warning: add \`.distrojs/\` to .gitignore — it holds dev keys (${file})`);
  return keys;
}

// the rule may live in a .gitignore at any level up to the git root (monorepo) — walk upward
function isGitignored(appRoot) {
  let dir = appRoot;
  for (let depth = 0; depth < 8; depth++) {
    const gitignore = path.join(dir, '.gitignore');
    if (fs.existsSync(gitignore) && fs.readFileSync(gitignore, 'utf8').split('\n')
      .some((line) => line.trim().replace(/^\*\*\//, '').replace(/\/$/, '') === '.distrojs')) {
      return true;
    }
    if (fs.existsSync(path.join(dir, '.git'))) return false;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

/**
 * Closed-dev registry: credentials of self entries double as the KEY TABLE of the fake S3, and
 * an entry's `intent` is the ACL (read: get/conditionalGet/list; read-write: + put/delete).
 * Order matters for `pick`: the content read entry before rw (reads get the read key), the
 * private-code web connector before s3 (same URLs as the CDN form).
 */
export function devRegistry(origin, keys) {
  const base = origin.replace(/\/+$/, '');
  const endpoint = `${base}/__distrojs_s3__/`;
  return [
    { name: 'dev', store: 'content', intent: 'read', connector: { transport: 's3', endpoint, bucket: 'content', credentials: keys.read } },
    { name: 'dev', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'content', credentials: keys.write } },
    { name: 'dev', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${base}/` } },
    // uploads (media/…) go through the S3 form of the public store with the WRITE key; the web
    // entry above stays first — reading and the public base keep their plain URLs
    { name: 'dev', store: 'public-code', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'public-code', credentials: keys.write } },
    { name: 'dev', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${base}/private/` } },
    { name: 'dev', store: 'private-code', intent: 'read', connector: { transport: 's3', endpoint, bucket: 'private-code', credentials: keys.read } },
  ];
}
