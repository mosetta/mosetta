import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { acquireDevProfileWriter } from './devProfileWriter';
import type { IDevContentProfileConfig } from './devServerTypes';

interface ILocalCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

interface IDevKeys {
  readonly read: ILocalCredentials;
  readonly write: ILocalCredentials;
}

// the rule may live in a .gitignore at any level up to the git root (monorepo) — walk upward
function isGitignored(appRoot: string): boolean {
  let dir = appRoot;
  for (let depth = 0; depth < 8; depth++) {
    const gitignore = path.join(dir, '.gitignore');
    if (fs.existsSync(gitignore) && fs.readFileSync(gitignore, 'utf8').split('\n')
      .some((line) => line.trim().replace(/^\*\*\//, '').replace(/\/$/, '') === '.mosetta')) {
      return true;
    }
    if (fs.existsSync(path.join(dir, '.git'))) return false;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

function validCredentials(pair?: ILocalCredentials): boolean {
  return Boolean(pair?.accessKeyId && pair.secretAccessKey);
}

/**
 * Closed-dev keys. There is no "open mode": keys always exist — dev itself gets them for free
 * (this module generates and seeds them), so there is no reason to weaken the model.
 *
 * Two pairs: READ (distributable — handed to the tunnel consumer and shipped into the isolate
 * projection) and WRITE (never leaves the machine; enters an isolate only via a
 * `contentWriters` grant). Keys live in `.mosetta/devKeys.json` at the app root and survive
 * restarts — the tunnel consumer never needs re-keying. The directory must be in `.gitignore` —
 * the secret must not reach the repository; the CLI warns about it.
 */
function loadDevKeys(appRoot: string, log?: (line: string) => void): IDevKeys {
  const dir = path.join(appRoot, '.mosetta');
  const file = path.join(dir, 'devKeys.json');
  let keys: IDevKeys | null = null;
  try {
    keys = JSON.parse(fs.readFileSync(file, 'utf8')) as IDevKeys;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!keys || !validCredentials(keys.read) || !validCredentials(keys.write)) {
    const pair = (prefix: string) => ({
      accessKeyId: `${prefix}${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      secretAccessKey: crypto.randomBytes(32).toString('hex'),
    });
    keys = { read: pair('DEVR'), write: pair('DEVW') };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  }
  if (!isGitignored(appRoot) && log) log(`warning: add \`.mosetta/\` to .gitignore — it holds dev keys (${file})`);
  return keys;
}

/**
 * Closed-dev registry: credentials of self entries double as the KEY TABLE of the fake S3, and
 * an entry's `intent` is the ACL (read: get/conditionalGet/list; read-write: + put/delete).
 * Order matters for `pick`: the content read entry before rw (reads get the read key), the
 * private-code web connector before s3 (same URLs as the CDN form).
 */
function devRegistry(origin: string, keys: IDevKeys) {
  const base = origin.replace(/\/+$/, '');
  const endpoint = `${base}/__mosetta_s3__/`;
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

export interface ILocalDevProfile {
  readonly keys: IDevKeys;
  readonly contentProfile: IDevContentProfileConfig;
  readonly browserLinkPath: string;
  readonly browserLink: string;
  readonly registry: ReturnType<typeof devRegistry>;
  providersForOrigin(origin: string): string;
  release(): void;
}

/** Keep the single writer lock until the HTTP server and all local stores have closed. */
export function openLocalDevProfile(appRoot: string, contentRoot: string, log?: (line: string) => void): ILocalDevProfile {
  const writer = acquireDevProfileWriter(contentRoot);
  try {
    for (const dir of ['pages', 'prefabs', 'media']) fs.mkdirSync(path.join(contentRoot, dir), { recursive: true });
    const keys = loadDevKeys(appRoot, log);
    const bootstrap = crypto.randomBytes(48).toString('hex');
    const browserLinkPath = path.join(writer.directory, 'developer-login.url');
    let browserLink = '';
    let registry: ReturnType<typeof devRegistry> = [];
    return {
      keys,
      browserLinkPath,
      get browserLink() {
        return browserLink;
      },
      get registry() {
        return registry;
      },
      contentProfile: {
        root: crypto.createHash('sha256').update(contentRoot).digest('hex'),
        bootstrap,
        expiresAtMs: Date.now() + 8 * 60 * 60 * 1000,
        stateDir: path.join(writer.directory, 'state'),
      },
      providersForOrigin(origin) {
        registry = devRegistry(origin, keys);
        const link = new URL('/__mosetta__/dev/session', origin);
        link.searchParams.set('key', bootstrap);
        browserLink = link.toString();
        fs.writeFileSync(browserLinkPath, browserLink + '\n', { mode: 0o600 });
        fs.chmodSync(browserLinkPath, 0o600);
        return JSON.stringify(registry);
      },
      release() {
        try {
          if (browserLink && fs.readFileSync(browserLinkPath, 'utf8').trim() === browserLink) fs.unlinkSync(browserLinkPath);
        } catch {
          // safe: the developer may have already removed the one-time link.
        } finally {
          writer.release();
        }
      },
    };
  } catch (error) {
    writer.release();
    throw error;
  }
}
