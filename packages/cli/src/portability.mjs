/**
 * @doc mosetta export / mosetta import
 *
 * `mosetta export <site> [--out <file.tar.gz>] [--cabinet <url>] [--target <name>] [--root <dir>]`
 * `mosetta import <file.tar.gz> --site <site> [--cabinet <url>] [--target <name>] [--root <dir>]`
 * `mosetta import <file.tar.gz> --local [--root <dir>]`
 *
 * Export and import full site archives (content, media, app database) through the installation's
 * authenticated portability endpoints (`/__mosetta__/sites/<site>/site-export` and `site-import`).
 * `--local` installs the archive in a separate managed profile of a checkout containing the app code
 * and its tile dependencies. Run `mosetta dev` in that checkout to open the imported site.
 * Application database dumps require Node.js 24.10 or later for guarded SQL restoration.
 */
import fs from 'node:fs';
import path from 'node:path';
import { installationOf, publishTargetOf, tokenFor } from './login.mjs';

/**
 * Parse CLI arguments for:
 * `mosetta export <site> [--out <file.tar.gz>] [--cabinet <url>] [--target <name>] [--root <dir>]`
 * @param {string[]} args
 * @returns {{
 *   site: string | null,
 *   out: string | undefined,
 *   cabinet: string | undefined,
 *   target: string,
 * }}
 */
export function parseExportArgs(args) {
  const positional = [];
  let siteFlag;
  let out;
  let cabinet;
  let target = 'default';

  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--out') {
      out = args[i + 1];
      i += 1;
    } else if (word === '--site') {
      siteFlag = args[i + 1];
      i += 1;
    } else if (word === '--cabinet') {
      cabinet = args[i + 1];
      i += 1;
    } else if (word === '--target') {
      target = args[i + 1];
      i += 1;
    } else if (word === '--root') {
      i += 1;
    } else if (!word.startsWith('-')) {
      positional.push(word);
    }
  }

  return {
    site: positional[0] ?? siteFlag ?? null,
    out,
    cabinet,
    target,
  };
}

/**
 * Parse CLI arguments for:
 * `mosetta import <file.tar.gz> --site <site> [--cabinet <url>] [--target <name>] [--root <dir>]`
 * (or positional `mosetta import <file.tar.gz> <site>` when `--site` is omitted).
 * @param {string[]} args
 * @returns {{
 *   file: string | null,
 *   site: string | null,
 *   cabinet: string | undefined,
 *   target: string,
 * }}
 */
export function parseImportArgs(args) {
  const positional = [];
  let site;
  let cabinet;
  let target = 'default';

  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--site') {
      site = args[i + 1];
      i += 1;
    } else if (word === '--cabinet') {
      cabinet = args[i + 1];
      i += 1;
    } else if (word === '--target') {
      target = args[i + 1];
      i += 1;
    } else if (word === '--root') {
      i += 1;
    } else if (!word.startsWith('-')) {
      positional.push(word);
    }
  }

  return {
    file: positional[0] ?? null,
    site: site ?? positional[1] ?? null,
    cabinet,
    target,
  };
}

/** Only destinations recorded by an explicit login may receive a forwarded credential. */
function within(location, origin, destinations) {
  const to = new URL(location, origin);
  return !to.username && !to.password && (to.origin === new URL(origin).origin || destinations.includes(to.origin));
}

/**
 * Follow 307/308 redirects only within pinned destinations.
 * @param {typeof fetch} fetchImpl
 * @param {string} origin
 * @param {string} url
 * @param {RequestInit} init
 * @param {string[]} destinations
 * @param {string} label
 * @returns {Promise<Response>}
 */
async function callOf(fetchImpl, origin, url, init, destinations, label) {
  let at = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const res = await fetchImpl(at, { ...init, redirect: 'manual' });
    const location = res.headers.get('location');
    if ((res.status !== 307 && res.status !== 308) || !location) return res;
    if (!within(location, origin, destinations)) {
      throw new Error(`${label}: ${origin} sends the call outside its pinned destinations (${new URL(location, at).host}) — not followed`);
    }
    at = new URL(location, at).href;
  }
  throw new Error(`${label}: ${origin} keeps sending the call on`);
}

/**
 * Parse a non-OK response into a clear Error, extracting `{ error: { code?, message } }` when present.
 * @param {Response} res
 * @param {string} label
 * @returns {Promise<Error>}
 */
async function errorFromResponse(res, label) {
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch { /* non-JSON body — reported below as plain text */ }

  const errorObj = body && typeof body === 'object' && body.error && typeof body.error === 'object'
    ? body.error
    : null;
  const code = typeof errorObj?.code === 'string' && errorObj.code
    ? errorObj.code
    : typeof body?.code === 'string' && body.code
      ? body.code
      : null;
  const message = typeof errorObj?.message === 'string' && errorObj.message
    ? errorObj.message
    : typeof body?.message === 'string' && body.message
      ? body.message
      : typeof body?.error === 'string' && body.error
        ? body.error
        : null;

  let detail = '';
  if (code && message) detail = ` ${code} — ${message}`;
  else if (message) detail = ` ${message}`;
  else if (code) detail = ` ${code}`;
  else if (text) detail = ` ${text.slice(0, 200)}`;

  return new Error(`${label}: ${res.status}${detail}`);
}

/**
 * Validate a site identifier for URL encoding and default filename safety.
 * @param {string | null | undefined} site
 * @param {string} label
 * @param {string} usage
 * @returns {string}
 */
function requireSite(site, label, usage) {
  if (typeof site !== 'string' || !site.trim()) {
    throw new Error(`${label}: provide a site name — ${usage}`);
  }
  const trimmed = site.trim();
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error(`${label}: invalid site name "${trimmed}"`);
  }
  return trimmed;
}

/**
 * Format a byte length into a concise human-readable string with exact byte count.
 * @param {number} bytes
 * @returns {string}
 */
function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB (${bytes} B)`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB (${bytes} B)`;
}

/**
 * Resolve installation origin and Bearer token for export/import commands.
 * @param {string} root
 * @param {{
 *   label: string,
 *   target?: string,
 *   cabinet?: string,
 *   token?: string,
 *   fetchImpl?: typeof fetch,
 *   env?: NodeJS.ProcessEnv,
 *   dir?: string,
 * }} options
 * @returns {Promise<{ origin: string, token: string, destinations: string[] }>}
 */
async function resolveInstallationAuth(root, {
  label,
  target = 'default',
  cabinet,
  token,
  fetchImpl = fetch,
  env = process.env,
  dir,
}) {
  const where = publishTargetOf(root, target, { cabinet, defaultToCloud: true });
  const origin = installationOf(where.cabinet);
  const held = token
    ? { token, destinations: [origin] }
    : await tokenFor(origin, { env, fetchImpl, destination: origin, ...(dir ? { dir } : {}) });
  if (!held) {
    throw new Error(
      `${label}: not signed in to ${origin} — run: mosetta login${cabinet ? ` --cabinet ${cabinet}` : target === 'default' ? '' : ` --target ${target}`}`,
    );
  }
  return {
    origin,
    token: held.token,
    destinations: held.destinations ?? [origin],
  };
}

/**
 * Export a site archive (`GET <origin>/__mosetta__/sites/<site>/site-export`) to disk.
 * @param {string} root
 * @param {{
 *   site?: string | null,
 *   out?: string,
 *   cabinet?: string,
 *   target?: string,
 *   token?: string,
 *   fetchImpl?: typeof fetch,
 *   env?: NodeJS.ProcessEnv,
 *   dir?: string,
 * }} [options]
 * @returns {Promise<{
 *   site: string,
 *   cabinet: string,
 *   outPath: string,
 *   bytes: number,
 * }>}
 */
export async function exportSiteCli(root, {
  site,
  out,
  cabinet,
  target = 'default',
  token,
  fetchImpl = fetch,
  env = process.env,
  dir,
} = {}) {
  const resolvedSite = requireSite(site, 'export', 'mosetta export <site> [--out <file.tar.gz>]');
  const { origin, token: bearer, destinations } = await resolveInstallationAuth(root, {
    label: 'export',
    target,
    cabinet,
    token,
    fetchImpl,
    env,
    dir,
  });

  const outFile = typeof out === 'string' && out.trim() ? out.trim() : `${resolvedSite}.mosetta-site.tar.gz`;
  const outPath = path.resolve(root, outFile);
  const url = `${origin}/__mosetta__/sites/${encodeURIComponent(resolvedSite)}/site-export`;

  const res = await callOf(
    fetchImpl,
    origin,
    url,
    {
      method: 'GET',
      headers: {
        authorization: `Bearer ${bearer}`,
        accept: 'application/gzip',
      },
    },
    destinations,
    'export',
  );

  if (!res.ok) {
    throw await errorFromResponse(res, 'export');
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, bytes);

  return {
    site: resolvedSite,
    cabinet: origin,
    outPath,
    bytes: bytes.byteLength,
  };
}

/**
 * Import a `.tar.gz` site archive from disk (`POST <origin>/__mosetta__/sites/<site>/site-import`).
 * @param {string} root
 * @param {{
 *   file?: string | null,
 *   site?: string | null,
 *   cabinet?: string,
 *   target?: string,
 *   token?: string,
 *   fetchImpl?: typeof fetch,
 *   env?: NodeJS.ProcessEnv,
 *   dir?: string,
 * }} [options]
 * @returns {Promise<{
 *   site: string,
 *   cabinet: string,
 *   filePath: string,
 *   bytes: number,
 *   targetProjectId: string | null,
 *   sourceSubdomain: string | null,
 *   contentFilesRestored: number,
 *   mediaFilesRestored: number,
 *   appDatabaseRestored: boolean,
 *   raw: Record<string, unknown>,
 * }>}
 */
export async function importSiteCli(root, {
  file,
  site,
  cabinet,
  target = 'default',
  token,
  fetchImpl = fetch,
  env = process.env,
  dir,
} = {}) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new Error('import: provide an archive file — mosetta import <file.tar.gz> --site <site>');
  }
  const resolvedSite = requireSite(site, 'import', 'mosetta import <file.tar.gz> --site <site>');
  const filePath = path.resolve(root, file.trim());

  let bytes;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new Error(`import: "${filePath}" is not a file`);
    }
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      throw new Error(`import: archive file not found: ${filePath}`);
    }
    throw err;
  }

  if (bytes.byteLength === 0) {
    throw new Error(`import: archive file is empty: ${filePath}`);
  }

  const { origin, token: bearer, destinations } = await resolveInstallationAuth(root, {
    label: 'import',
    target,
    cabinet,
    token,
    fetchImpl,
    env,
    dir,
  });

  const url = `${origin}/__mosetta__/sites/${encodeURIComponent(resolvedSite)}/site-import`;
  const res = await callOf(
    fetchImpl,
    origin,
    url,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/gzip',
        accept: 'application/json',
      },
      body: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    },
    destinations,
    'import',
  );

  if (!res.ok) {
    throw await errorFromResponse(res, 'import');
  }

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`import: unexpected non-JSON response from ${origin}`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`import: unexpected response shape from ${origin}`);
  }

  return {
    site: resolvedSite,
    cabinet: origin,
    filePath,
    bytes: bytes.byteLength,
    targetProjectId: typeof body.targetProjectId === 'string' ? body.targetProjectId : null,
    sourceSubdomain: typeof body.sourceSubdomain === 'string' ? body.sourceSubdomain : null,
    contentFilesRestored: typeof body.contentFilesRestored === 'number' ? body.contentFilesRestored : 0,
    mediaFilesRestored: typeof body.mediaFilesRestored === 'number' ? body.mediaFilesRestored : 0,
    appDatabaseRestored: Boolean(body.appDatabaseRestored),
    raw: body,
  };
}

/**
 * Human-readable CLI output lines for `exportSiteCli` results.
 * @param {{
 *   site: string,
 *   cabinet: string,
 *   outPath: string,
 *   bytes: number,
 * }} result
 * @returns {string[]}
 */
export function exportSummaryLines(result) {
  return [
    `Exported site "${result.site}" from ${result.cabinet} -> ${result.outPath} (${formatByteSize(result.bytes)})`,
  ];
}

/**
 * Human-readable CLI output lines for `importSiteCli` results.
 * @param {{
 *   site: string,
 *   cabinet: string,
 *   filePath: string,
 *   bytes: number,
 *   targetProjectId: string | null,
 *   sourceSubdomain: string | null,
 *   contentFilesRestored: number,
 *   mediaFilesRestored: number,
 *   appDatabaseRestored: boolean,
 * }} result
 * @returns {string[]}
 */
export function importSummaryLines(result) {
  const from = result.sourceSubdomain ? ` (from "${result.sourceSubdomain}")` : '';
  const targetId = result.targetProjectId ? ` [${result.targetProjectId}]` : '';
  return [
    `Imported ${result.filePath} (${formatByteSize(result.bytes)}) into site "${result.site}"${targetId}${from} on ${result.cabinet}`,
    `Restored: ${result.contentFilesRestored} content file(s), ${result.mediaFilesRestored} media file(s), app database: ${result.appDatabaseRestored ? 'yes' : 'no'}`,
  ];
}
