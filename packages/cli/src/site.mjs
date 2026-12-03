/**
 * @doc mosetta site
 *
 * `mosetta site create <name> [--cabinet <origin>] [--api <origin>] [--target <name>] [--no-link]`
 * `mosetta site list [--cabinet <origin>] [--api <origin>] [--target <name>]`
 *
 * Create and list sites through Cabinet's `projects` server-action module using the CLI's
 * saved OAuth Bearer token (`mosetta login` or `MOSETTA_TOKEN`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  installationOf,
  linkPublishTarget,
  packageMismatchWarning,
  pinnedSiblingApi,
  publishTargetOf,
  tokenFor,
} from './login.mjs';
import { silentLog } from './log.mjs';

export const SITE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Returns true when `value` is a valid 2–63 character lowercase site subdomain. */
export function isValidSiteName(value) {
  return typeof value === 'string' && value.length >= 2 && value.length <= 63 && SITE_NAME_RE.test(value);
}

/**
 * Parse CLI arguments for:
 * - `mosetta site create <name> [--cabinet <origin>] [--api <origin>] [--target <name>] [--no-link]`
 * - `mosetta site list [--cabinet <origin>] [--api <origin>] [--target <name>]`
 */
export function parseSiteArgs(args) {
  const positional = [];
  let cabinet;
  let api;
  let target = 'default';
  let link = true;

  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--no-link') {
      link = false;
    } else if (word === '--cabinet') {
      cabinet = args[i + 1];
      i += 1;
    } else if (word === '--api') {
      api = args[i + 1];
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
    sub: positional[0] ?? null,
    name: positional[1] ?? null,
    cabinet,
    api,
    target,
    link,
  };
}

/** Only destinations recorded by an explicit login may receive a forwarded credential. */
function within(location, origin, destinations) {
  const to = new URL(location, origin);
  return !to.username && !to.password && (to.origin === new URL(origin).origin || destinations.includes(to.origin));
}

/** Follow 307/308 redirects only within pinned destinations. */
async function callOf(fetchImpl, origin, url, init, destinations) {
  let at = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const res = await fetchImpl(at, { ...init, redirect: 'manual' });
    const location = res.headers.get('location');
    if ((res.status !== 307 && res.status !== 308) || !location) return res;
    if (!within(location, origin, destinations)) {
      throw new Error(`site: ${origin} sends the call outside its pinned destinations (${new URL(location, at).host}) — not followed`);
    }
    at = new URL(location, at).href;
  }
  throw new Error(`site: ${origin} keeps sending the call on`);
}

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Discover Cabinet's `projects` server-action module id from `GET <origin>/api/server-action/`.
 */
export async function discoverProjectsModule({
  origin,
  token,
  destinations = [origin],
  fetchImpl = fetch,
  label = 'site',
} = {}) {
  if (!token) throw new Error(`${label}: not signed in to ${origin} — run: mosetta login`);
  const base = installationOf(origin);
  const res = await callOf(
    fetchImpl,
    base,
    `${base}/api/server-action/`,
    {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      },
    },
    destinations,
  );
  if (res.status === 401) {
    throw new Error(`${label}: ${base} refused the sign-in — run: mosetta login`);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label}: ${base} answered ${res.status} discovering server actions${text ? ` — ${text.slice(0, 200)}` : ''}`);
  }
  const parsed = parseJsonSafe(text);
  const modules = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.modules)
      ? parsed.modules
      : [];
  const projectsMod = modules.find(
    (mod) => Array.isArray(mod?.actions) && mod.actions.some((action) => action === 'createSite' || action?.name === 'createSite'),
  );
  const moduleId = projectsMod?.module ?? projectsMod?.id ?? projectsMod?.moduleId ?? null;
  if (!moduleId) {
    throw new Error(`${label}: could not locate Cabinet projects server-action module at ${base}/api/server-action/`);
  }
  return moduleId;
}

/**
 * Provision a new site on Cabinet via `projects/createSite`.
 */
export async function createSiteOnCabinet({
  origin,
  token,
  subdomain,
  destinations = [origin],
  fetchImpl = fetch,
  requestId = crypto.randomUUID(),
} = {}) {
  if (!isValidSiteName(subdomain)) {
    throw new Error(`site create: invalid site name "${subdomain ?? ''}" — use 2–63 lowercase letters, digits, and hyphens (no leading or trailing hyphen)`);
  }
  if (!token) {
    throw new Error(`site create: not signed in to ${origin} — run: mosetta login`);
  }
  const base = installationOf(origin);
  const projectsModuleId = await discoverProjectsModule({
    origin: base,
    token,
    destinations,
    fetchImpl,
    label: 'site create',
  });
  const res = await callOf(
    fetchImpl,
    base,
    `${base}/api/server-action/${encodeURIComponent(projectsModuleId)}/createSite`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        origin: base,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ requestId, subdomain }),
    },
    destinations,
  );
  if (res.status === 401) {
    throw new Error(`site create: ${base} refused the sign-in — run: mosetta login`);
  }
  const text = await res.text();
  const body = parseJsonSafe(text);
  if (body && body.ok === false) {
    const code = body.code ?? 'CREATE_FAILED';
    const message = body.message ?? 'The site could not be created.';
    const err = new Error(`site create: ${code} — ${message}`);
    err.code = code;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`site create: ${base} answered ${res.status}${text ? ` — ${text.slice(0, 200)}` : ''}`);
  }
  if (!body?.ok) {
    const code = body?.code ?? 'CREATE_FAILED';
    const message = body?.message ?? 'The site could not be created.';
    const err = new Error(`site create: ${code} — ${message}`);
    err.code = code;
    throw err;
  }
  return {
    id: body.id,
    subdomain: body.subdomain ?? subdomain,
    namespace: body.namespace ?? body.subdomain ?? subdomain,
    raw: body,
  };
}

/**
 * List the signed-in account's sites and quota via Cabinet's `projects/myAccount`.
 */
export async function listAccountSites({
  origin,
  token,
  destinations = [origin],
  fetchImpl = fetch,
} = {}) {
  if (!token) {
    throw new Error(`site list: not signed in to ${origin} — run: mosetta login`);
  }
  const base = installationOf(origin);
  const projectsModuleId = await discoverProjectsModule({
    origin: base,
    token,
    destinations,
    fetchImpl,
    label: 'site list',
  });
  const res = await callOf(
    fetchImpl,
    base,
    `${base}/api/server-action/${encodeURIComponent(projectsModuleId)}/myAccount`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        origin: base,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({}),
    },
    destinations,
  );
  if (res.status === 401) {
    throw new Error(`site list: ${base} refused the sign-in — run: mosetta login`);
  }
  const text = await res.text();
  const body = parseJsonSafe(text);
  if (body && body.ok === false) {
    const code = body.code ?? 'LIST_FAILED';
    const message = body.message ?? 'The account could not be loaded.';
    const err = new Error(`site list: ${code} — ${message}`);
    err.code = code;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`site list: ${base} answered ${res.status}${text ? ` — ${text.slice(0, 200)}` : ''}`);
  }
  if (!body?.ok || !body?.account) {
    const code = body?.code ?? 'LIST_FAILED';
    const message = body?.message ?? 'Unexpected response loading account sites.';
    const err = new Error(`site list: ${code} — ${message}`);
    err.code = code;
    throw err;
  }
  return body.account;
}

/**
 * Execute `mosetta site create <name>` or `mosetta site list`.
 * @param {string} root
 * @param {{
 *   sub?: string | null,
 *   name?: string | null,
 *   target?: string,
 *   cabinet?: string,
 *   api?: string,
 *   link?: boolean,
 *   token?: string,
 *   fetchImpl?: typeof fetch,
 *   env?: NodeJS.ProcessEnv,
 *   dir?: string,
 *   log?: (line: string) => unknown,
 * }} [options]
 */
export async function siteCommand(root, {
  sub,
  name,
  target = 'default',
  cabinet,
  api,
  link = true,
  token,
  fetchImpl = fetch,
  env = process.env,
  dir,
  log = silentLog,
} = {}) {
  if (sub !== 'create' && sub !== 'list') {
    throw new Error('site: use `mosetta site create <name>` or `mosetta site list`');
  }
  if (sub === 'create') {
    if (!name) {
      throw new Error('site create: provide a site name — mosetta site create <name>');
    }
    if (!isValidSiteName(name)) {
      throw new Error(`site create: invalid site name "${name}" — use 2–63 lowercase letters, digits, and hyphens (no leading or trailing hyphen)`);
    }
  }

  const where = publishTargetOf(root, target, { cabinet, defaultToCloud: true });
  const origin = installationOf(where.cabinet);

  const held = token
    ? { token, destinations: [origin] }
    : await tokenFor(origin, { env, fetchImpl, destination: origin, ...(dir ? { dir } : {}) });
  if (!held) {
    throw new Error(`site ${sub}: not signed in to ${origin} — run: mosetta login${cabinet ? ` --cabinet ${cabinet}` : target === 'default' ? '' : ` --target ${target}`}`);
  }
  const resolvedApi = api
    ? installationOf(api)
    : where.api
      ? installationOf(where.api)
      : pinnedSiblingApi(origin, held.destinations) ?? undefined;

  if (sub === 'create') {
    const created = await createSiteOnCabinet({
      origin,
      token: held.token,
      subdomain: name,
      destinations: held.destinations ?? [origin],
      fetchImpl,
    });
    let linked = null;
    if (link && fs.existsSync(path.join(root, 'package.json'))) {
      linked = await linkPublishTarget({
        root,
        target,
        cabinet: origin,
        api: resolvedApi,
        site: created.subdomain,
        namespace: created.namespace,
        force: true,
        log,
      });
    }
    return {
      sub: 'create',
      cabinet: origin,
      ...(resolvedApi ? { api: resolvedApi } : {}),
      target,
      site: created,
      linked,
    };
  }

  const account = await listAccountSites({
    origin,
    token: held.token,
    destinations: held.destinations ?? [origin],
    fetchImpl,
  });
  return {
    sub: 'list',
    cabinet: origin,
    account,
  };
}

/**
 * Human-readable CLI output lines for `siteCommand` results.
 */
export function siteSummaryLines(result) {
  if (result.sub === 'create') {
    const lines = [];
    const host = result.site?.raw?.host;
    const hostNote = host ? ` (${/^https?:\/\//.test(host) ? host : `https://${host}`})` : '';
    lines.push(`Created site "${result.site.subdomain}"${hostNote} on ${result.cabinet}`);
    if (result.linked?.linked) {
      lines.push(`Linked targets.${result.linked.target} in .mosetta/publish.json -> project "${result.linked.project ?? result.linked.site}", target "${result.linked.entry.target}"`);
    }
    if (result.linked?.packageMismatch) {
      lines.push(packageMismatchWarning(result.linked.packageMismatch));
    }
    lines.push('Next: mosetta build && mosetta push --draft');
    return lines;
  }

  const account = result.account ?? {};
  const projects = Array.isArray(account.projects) ? account.projects : [];
  const owned = account.owned ?? projects.length;
  const limit = account.limit ?? '?';
  const lines = [
    `Sites on ${result.cabinet}${account.login ? ` (${account.login})` : ''}: ${owned}/${limit} used`,
  ];
  if (projects.length === 0) {
    lines.push('  (no sites yet — create one with: mosetta site create <name>)');
  } else {
    for (const project of projects) {
      const url = project.publicOrigin
        ? project.publicOrigin
        : project.host
          ? (/^https?:\/\//.test(project.host) ? project.host : `https://${project.host}`)
          : '';
      const status = project.status ? ` [${project.status}]` : '';
      lines.push(`  ${project.subdomain}${url ? `  ${url}` : ''}${status}`);
    }
  }
  return lines;
}
