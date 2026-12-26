/**
 * @doc mosetta login
 *
 * Connect this CLI to Root with a short device code and explicit program consent. Tokens are
 * refreshed once under a cross-process lock; an unknown rotation requires a new login.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { isValidPackageName, parsePackageName } from '@mosetta/runtime/naming';
import { cloudApiOrigins, credentialPath, forgetCredential, readCredential, withCredentialLock, writeCredential } from './oauthCredentials.mjs';
import { currentToken, deviceLogin, discover, originOf } from './oauthClient.mjs';
import { answersOf } from './mcp.mjs';
import { createSiteOnCabinet, isValidSiteName } from './site.mjs';
import { isSiteUrl, parseSiteTargetUrl } from './siteUrl.mjs';

export const DEFAULT_CLOUD_CABINET = 'https://platform.mosetta.org';
export const DEFAULT_CLOUD_API = 'https://api.mosetta.org';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function knownApiForCabinet(cabinet) {
  try {
    return cloudApiOrigins[originOf(cabinet)] ?? null;
  } catch {
    return null;
  }
}

export function siblingApiCandidate(cabinet) {
  try {
    const url = new URL(cabinet);
    if (!url.hostname.startsWith('platform.')) return null;
    const suffix = url.hostname.slice('platform.'.length);
    if (!suffix) return null;
    return `${url.protocol}//api.${suffix}${url.port ? `:${url.port}` : ''}`;
  } catch {
    return null;
  }
}

export async function discoverSiblingApi(cabinet, expectedIssuer, fetchImpl = fetch) {
  const known = knownApiForCabinet(cabinet);
  if (known) return known;
  const candidate = siblingApiCandidate(cabinet);
  if (!candidate) return null;
  try {
    const expectedOrigin = originOf(expectedIssuer);
    const res = await fetchImpl(`${candidate}/.well-known/oauth-protected-resource/mcp`, {
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) return null;
    const value = await res.json();
    if (!isPlainObject(value)) return null;
    if (value.resource !== `${candidate}/mcp`) return null;
    if (!Array.isArray(value.authorization_servers) || value.authorization_servers.length !== 1) return null;
    if (originOf(value.authorization_servers[0]) !== expectedOrigin) return null;
    return candidate;
  } catch {
    return null;
  }
}

export function pinnedSiblingApi(cabinet, destinations) {
  const candidate = siblingApiCandidate(cabinet);
  return candidate && Array.isArray(destinations) && destinations.includes(candidate) ? candidate : null;
}

export function publishConfigPath(root) {
  return path.join(root, '.mosetta', 'publish.json');
}

export function hasPublishConfigFile(root) {
  return fs.existsSync(publishConfigPath(root));
}

export function readPublishConfig(root) {
  const file = publishConfigPath(root);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      return { exists: false, config: { targets: {} } };
    }
    throw new Error(`publish: failed to read ${file} (${err instanceof Error ? err.message : String(err)})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`publish: ${file} is malformed JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`publish: ${file} must contain a JSON object`);
  }
  if (parsed.targets !== undefined && !isPlainObject(parsed.targets)) {
    throw new Error(`publish: ${file} "targets" must be a JSON object`);
  }
  return {
    exists: true,
    config: { targets: isPlainObject(parsed.targets) ? { ...parsed.targets } : {} },
  };
}

export function writePublishConfig(root, config) {
  const file = publishConfigPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return file;
}

export function parsePaletteTarget(target) {
  if (typeof target !== 'string' || !target.startsWith('palettes/')) return null;
  const pkg = target.slice('palettes/'.length);
  return isValidPackageName(pkg) ? pkg : null;
}

export function packageTargetMismatch(pkgJson, publishEntry) {
  const palette = parsePaletteTarget(publishEntry?.target);
  const packageName = typeof pkgJson?.name === 'string' && pkgJson.name ? pkgJson.name : null;
  return palette && packageName && packageName !== palette ? { packageName, palette } : null;
}

export function packageMismatchWarning(mismatch) {
  return `Warning: package.json "name" ("${mismatch.packageName}") does not match linked site palette "palettes/${mismatch.palette}". Update the linked target with "mosetta link --target-path palettes/${mismatch.packageName}", or update package.json "name" to "${mismatch.palette}", before running mosetta push.`;
}

function readOptionalPackageJson(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return { exists: false, pkg: null };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return { exists: true, invalid: true, pkg: null };
  }
  if (!isPlainObject(parsed)) {
    return { exists: true, invalid: true, pkg: null };
  }
  return { exists: true, invalid: false, pkg: parsed };
}

function normalizeAuthOriginsList(value) {
  if (value === undefined) return undefined;
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',').map((s) => s.trim()).filter(Boolean)
      : null;
  if (!list || list.length > 16) {
    throw new Error('login: publish target.authOrigins must list at most 16 exact HTTPS origins');
  }
  return list.map((origin) => {
    const trimmed = String(origin).trim();
    if (originOf(trimmed) !== trimmed) {
      throw new Error('login: publish target.authOrigins must list exact HTTPS origins');
    }
    return trimmed;
  });
}

function trimmedString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function publishTargetOf(
  root,
  name = 'default',
  {
    cabinet,
    api,
    targetPath,
    project,
    paletteId,
    authOrigins,
    released,
    env = process.env,
    defaultToCloud = false,
  } = {},
) {
  const { config } = readPublishConfig(root);
  const rawEntry = config.targets?.[name];
  if (rawEntry !== undefined && !isPlainObject(rawEntry)) {
    throw new Error(`publish: ${publishConfigPath(root)} targets.${name} must be a JSON object`);
  }
  const entry = rawEntry ?? null;

  const envCabinet = trimmedString(env?.MOSETTA_CABINET);
  const envApi = trimmedString(env?.MOSETTA_API);
  const envTarget = trimmedString(env?.MOSETTA_TARGET);
  const envProject = trimmedString(env?.MOSETTA_PROJECT);
  const envPaletteId = trimmedString(env?.MOSETTA_PALETTE_ID);
  const envAuthOrigins = trimmedString(env?.MOSETTA_AUTH_ORIGINS)
    ? env.MOSETTA_AUTH_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  const cliCabinet = trimmedString(cabinet);
  const cliApi = trimmedString(api);
  const cliTarget = trimmedString(targetPath);
  const cliProject = trimmedString(project);
  const cliPaletteId = trimmedString(paletteId);
  const cliAuthOrigins = Array.isArray(authOrigins) && authOrigins.length > 0
    ? authOrigins.map((s) => String(s).trim()).filter(Boolean)
    : undefined;

  const chosen = { ...(entry ?? {}) };
  const mergedCabinet = cliCabinet ?? envCabinet ?? trimmedString(entry?.cabinet);
  const mergedApi = cliApi ?? envApi ?? trimmedString(entry?.api);
  const mergedTarget = cliTarget ?? envTarget ?? trimmedString(entry?.target);
  const mergedProject = cliProject ?? envProject ?? trimmedString(entry?.project ?? entry?.site);
  const mergedPaletteId = cliPaletteId ?? envPaletteId ?? trimmedString(entry?.paletteId);
  const mergedAuthOrigins = cliAuthOrigins ?? envAuthOrigins ?? entry?.authOrigins;
  const mergedReleased = trimmedString(released) ?? trimmedString(entry?.released);

  if (mergedCabinet !== undefined) chosen.cabinet = originOf(mergedCabinet);
  if (mergedApi !== undefined) chosen.api = originOf(mergedApi);
  if (mergedTarget !== undefined) chosen.target = mergedTarget;
  if (mergedProject !== undefined) chosen.project = mergedProject;
  if (mergedPaletteId !== undefined) chosen.paletteId = mergedPaletteId;
  if (mergedReleased !== undefined) chosen.released = mergedReleased;
  if (mergedAuthOrigins !== undefined) chosen.authOrigins = normalizeAuthOriginsList(mergedAuthOrigins);

  if (!chosen.cabinet) {
    if (defaultToCloud) {
      chosen.cabinet = DEFAULT_CLOUD_CABINET;
      if (!chosen.api) chosen.api = DEFAULT_CLOUD_API;
    } else {
      throw new Error(`no installation to sign in to: ${publishConfigPath(root)} has no targets.${name}.cabinet — run "mosetta link" or pass --cabinet <origin> / MOSETTA_CABINET`);
    }
  } else if (defaultToCloud && !chosen.api) {
    const inferredApi = knownApiForCabinet(chosen.cabinet);
    if (inferredApi) chosen.api = inferredApi;
  }

  return chosen;
}

/**
 * Call a single MCP tool over Streamable HTTP JSON-RPC (`POST <api>/mcp`).
 * Handles both plain JSON and SSE (`text/event-stream` `data:` frames) responses.
 */
export async function callMcpTool({ api, token, name, args = {}, fetchImpl = fetch }) {
  if (!api) throw new Error(`mcp ${name}: missing API origin`);
  if (!token) throw new Error(`mcp ${name}: missing Bearer token`);
  const base = String(api).replace(/\/+$/, '');
  const res = await fetchImpl(`${base}/mcp`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  if (res.status === 401) {
    throw new Error(`mcp ${name}: ${base} refused the sign-in (expired or revoked) — run: mosetta login`);
  }
  let answers;
  try {
    answers = answersOf(text);
  } catch {
    throw new Error(`mcp ${name}: ${base} answered ${res.status}, not JSON-RPC: ${text.slice(0, 200)}`);
  }
  const rpc = answers.find((entry) => entry && typeof entry === 'object' && entry.id === 1) ?? answers[0];
  if (!rpc) {
    throw new Error(`mcp ${name}: ${base} answered ${res.status} with an empty JSON-RPC response`);
  }
  if (rpc.error) {
    throw new Error(`mcp ${name}: ${rpc.error.message ?? `JSON-RPC error ${rpc.error.code}`}`);
  }
  const result = rpc.result ?? {};
  let payload;
  if (result.structuredContent !== undefined) {
    payload = result.structuredContent;
  } else {
    const textItem = Array.isArray(result.content)
      ? result.content.find((item) => item?.type === 'text' && typeof item.text === 'string')
      : null;
    if (textItem) {
      try {
        payload = JSON.parse(textItem.text);
      } catch {
        payload = textItem.text;
      }
    } else {
      payload = result;
    }
  }
  if (result.isError) {
    const detail = typeof payload === 'string'
      ? payload
      : typeof payload?.error === 'string'
        ? payload.error
        : JSON.stringify(payload);
    throw new Error(`mcp ${name}: ${detail}`);
  }
  return payload;
}

async function promptCreateSiteFromTty({ defaultName = '', stdin, stdout }) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const hint = defaultName ? ` [${defaultName}]` : '';
    const raw = (await rl.question(`No sites found yet. Enter a new site name${hint} (or "skip"): `)).trim();
    if (raw.toLowerCase() === 'skip') return null;
    if (!raw) return defaultName || null;
    return raw;
  } finally {
    rl.close();
  }
}

async function promptSiteFromTty(sites, { defaultName = '', stdin, stdout }) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    stdout.write('Select a site to link in .mosetta/publish.json:\n');
    sites.forEach((entry, index) => {
      const addr = entry.address ? ` (${entry.address})` : '';
      stdout.write(`  ${index + 1}) ${entry.site}${addr}\n`);
    });
    const raw = (await rl.question('Site [1], "new [name]" to create, or "skip": ')).trim();
    if (raw.toLowerCase() === 'skip') return null;
    if (!raw) return sites[0]?.site ?? null;
    if (/^new(?:\s+(.+))?$/i.test(raw)) {
      const inlineName = raw.replace(/^new\s*/i, '').trim();
      if (inlineName) return { create: inlineName };
      const hint = defaultName ? ` [${defaultName}]` : '';
      const entered = (await rl.question(`New site name${hint} (or "skip"): `)).trim();
      if (entered.toLowerCase() === 'skip') return null;
      const name = entered || defaultName;
      return name ? { create: name } : null;
    }
    const byIndex = Number.parseInt(raw, 10);
    if (Number.isInteger(byIndex) && byIndex >= 1 && byIndex <= sites.length) {
      return sites[byIndex - 1].site;
    }
    const byName = sites.find((entry) => entry.site === raw);
    return byName ? byName.site : null;
  } finally {
    rl.close();
  }
}

/**
 * Post-login discovery & linking of `targets.<target>` in `<root>/.mosetta/publish.json`.
 * Never mutates `package.json` and never writes `mosetta.json`.
 * @param {{
 *   root: string,
 *   target?: string,
 *   cabinet?: string,
 *   api?: string,
 *   site?: string,
 *   targetPath?: string,
 *   paletteId?: string,
 *   authOrigins?: string[],
 *   namespace?: string,
 *   force?: boolean,
 *   token?: string,
 *   fetchImpl?: typeof fetch,
 *   promptSelect?: (sites: any[]) => unknown,
 *   promptCreate?: (ctx: { defaultName: string }) => unknown,
 *   createSite?: typeof createSiteOnCabinet,
 *   log?: (line: string) => unknown,
 *   env?: NodeJS.ProcessEnv,
 *   dir?: string,
 *   stdin?: import('node:stream').Readable & { isTTY?: boolean },
 *   stdout?: import('node:stream').Writable,
 * }} [options]
 */
export async function linkPublishTarget({
  root,
  target = 'default',
  cabinet,
  api,
  site,
  siteUrl,
  targetPath,
  paletteId,
  authOrigins,
  namespace,
  force = false,
  token,
  fetchImpl = fetch,
  promptSelect,
  promptCreate,
  createSite = createSiteOnCabinet,
  log = () => undefined,
  env = process.env,
  dir = configDir(env),
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  const pkgInfo = readOptionalPackageJson(root);
  if (pkgInfo.invalid) {
    return { linked: false, reason: 'invalid-package' };
  }
  const pkg = pkgInfo.pkg;

  const parsedUrl = isSiteUrl(siteUrl)
    ? parseSiteTargetUrl(siteUrl)
    : isSiteUrl(site)
      ? parseSiteTargetUrl(site)
      : null;
  const effectiveSite = parsedUrl ? parsedUrl.subdomain : site;
  const effectiveSiteUrl = parsedUrl ? parsedUrl.siteOrigin : undefined;
  const effectiveCabinet = cabinet ?? parsedUrl?.cabinet ?? undefined;
  const effectiveApi = api ?? parsedUrl?.api ?? undefined;

  const { config } = readPublishConfig(root);
  const existing = config.targets?.[target] ?? null;
  if (existing && !effectiveSite && !force) {
    return { linked: false, reason: 'already-linked', entry: existing };
  }

  const resolvedCabinet = effectiveCabinet
    ? originOf(effectiveCabinet)
    : existing?.cabinet && (!effectiveSiteUrl || existing.siteUrl === effectiveSiteUrl)
      ? originOf(existing.cabinet)
      : parsedUrl
        ? null
        : originOf(DEFAULT_CLOUD_CABINET);
  let savedDestinations = null;
  if (resolvedCabinet) {
    try {
      savedDestinations = readCredential(credentialPath(dir, resolvedCabinet))?.destinations ?? null;
    } catch { /* ignore unreadable or missing saved credential */ }
  }
  const resolvedApi = effectiveApi
    ? originOf(effectiveApi)
    : existing?.api && (!effectiveSiteUrl || existing.siteUrl === effectiveSiteUrl)
      ? originOf(existing.api)
      : resolvedCabinet
        ? knownApiForCabinet(resolvedCabinet) ?? pinnedSiblingApi(resolvedCabinet, savedDestinations)
        : null;

  const cliAuthOrigins = Array.isArray(authOrigins) && authOrigins.length > 0
    ? authOrigins.map((o) => originOf(String(o).trim()))
    : undefined;

  const pkgName = typeof pkg?.name === 'string' && isValidPackageName(pkg.name) ? pkg.name : null;
  const parsedPkgName = pkgName ? parsePackageName(pkgName) : null;
  const defaultName = parsedPkgName && isValidSiteName(parsedPkgName.name) ? parsedPkgName.name : '';

  const resolveCabinetAuth = async () => {
    if (token) return { token, destinations: [resolvedCabinet] };
    const held = await tokenFor(resolvedCabinet, {
      env,
      dir,
      fetchImpl,
      destination: resolvedCabinet,
      ...(cliAuthOrigins ? { authOrigins: cliAuthOrigins } : {}),
    });
    return held ? { token: held.token, destinations: held.destinations ?? [resolvedCabinet] } : null;
  };

  let chosenSite = effectiveSite ?? null;
  let selectedEntry = null;
  let resolvedNamespace = namespace ?? null;
  let createdSite = null;

  const provisionSite = async (subdomain) => {
    const auth = await resolveCabinetAuth();
    if (!auth) return { error: 'no-token' };
    const created = await createSite({
      origin: resolvedCabinet,
      token: auth.token,
      subdomain,
      destinations: auth.destinations,
      fetchImpl,
    });
    createdSite = created;
    chosenSite = created.subdomain;
    resolvedNamespace = namespace ?? created.namespace ?? created.subdomain;
    return { created };
  };

  if (!chosenSite) {
    if (!resolvedApi) {
      return { linked: false, reason: 'no-api' };
    }
    let sites = null;
    try {
      const bearer = token ?? (await tokenFor(resolvedCabinet, {
        env,
        dir,
        fetchImpl,
        destination: resolvedApi,
        ...(cliAuthOrigins ? { authOrigins: cliAuthOrigins } : {}),
      }))?.token ?? null;
      if (!bearer) return { linked: false, reason: 'no-token' };
      const discovered = await callMcpTool({ api: resolvedApi, token: bearer, name: 'list_sites', args: {}, fetchImpl });
      sites = Array.isArray(discovered) ? discovered.filter((item) => typeof item?.site === 'string' && item.site) : [];
    } catch {
      return { linked: false, reason: 'discovery-unavailable' };
    }

    if (sites.length === 0) {
      if (typeof promptCreate === 'function' || stdin?.isTTY) {
        const wanted = typeof promptCreate === 'function'
          ? await promptCreate({ defaultName })
          : await promptCreateSiteFromTty({ defaultName, stdin, stdout });
        const trimmed = typeof wanted === 'string' ? wanted.trim() : '';
        if (!trimmed) {
          return { linked: false, reason: 'skipped' };
        }
        const made = await provisionSite(trimmed);
        if (made.error) return { linked: false, reason: made.error };
      } else {
        log(`No sites found on ${resolvedCabinet} yet — create one with: mosetta site create <name>`);
        return { linked: false, reason: 'no-sites' };
      }
    } else {
      let selection = null;
      if (sites.length === 1) {
        selection = sites[0].site;
      } else if (typeof promptSelect === 'function') {
        selection = await promptSelect(sites);
      } else if (stdin?.isTTY) {
        selection = await promptSiteFromTty(sites, { defaultName, stdin, stdout });
      } else {
        return { linked: false, reason: 'multiple-sites', sites };
      }

      if (selection && typeof selection === 'object' && typeof selection.create === 'string') {
        const trimmed = selection.create.trim();
        if (!trimmed) return { linked: false, reason: 'skipped' };
        const made = await provisionSite(trimmed);
        if (made.error) return { linked: false, reason: made.error };
      } else if (typeof selection === 'string' && /^new\s+(.+)$/i.test(selection.trim())) {
        const trimmed = selection.trim().replace(/^new\s+/i, '').trim();
        const made = await provisionSite(trimmed);
        if (made.error) return { linked: false, reason: made.error };
      } else if (typeof selection === 'string' && selection) {
        chosenSite = selection;
        selectedEntry = sites.find((entry) => entry.site === chosenSite) ?? null;
      }

      if (!chosenSite) {
        return { linked: false, reason: 'skipped' };
      }
    }
  }

  const finalNamespace = resolvedNamespace ?? selectedEntry?.namespace ?? chosenSite;
  const existingProject = existing?.project ?? existing?.site;
  const nextTarget = trimmedString(targetPath)
    ?? ((force && namespace)
      ? `palettes/${finalNamespace}`
      : (existing?.target && existingProject === chosenSite)
        ? existing.target
        : `palettes/${pkgName ?? finalNamespace}`);

  const resolvedPaletteId = trimmedString(paletteId)
    ?? trimmedString(existing?.paletteId)
    ?? `pal_${crypto.randomUUID().replace(/-/g, '')}`;

  const nextAuthOrigins = cliAuthOrigins ?? (Array.isArray(existing?.authOrigins) ? existing.authOrigins : undefined);
  const resolvedSiteUrl = effectiveSiteUrl
    ?? (existingProject === chosenSite && typeof existing?.siteUrl === 'string' ? existing.siteUrl : undefined);
  const { site: _legacySite, ...keptExisting } = existing ?? {};
  const nextEntry = {
    ...keptExisting,
    ...(resolvedCabinet ? { cabinet: resolvedCabinet } : {}),
    ...(resolvedApi ? { api: resolvedApi } : {}),
    ...(nextAuthOrigins ? { authOrigins: nextAuthOrigins } : {}),
    ...(resolvedSiteUrl ? { siteUrl: resolvedSiteUrl } : {}),
    project: chosenSite,
    target: nextTarget,
    ...(parsePaletteTarget(nextTarget) || trimmedString(paletteId) ? { paletteId: resolvedPaletteId } : {}),
  };
  if (!resolvedCabinet) delete nextEntry.cabinet;
  if (!resolvedApi) delete nextEntry.api;

  const nextConfig = {
    targets: {
      ...config.targets,
      [target]: nextEntry,
    },
  };
  writePublishConfig(root, nextConfig);
  log(`Linked targets.${target} in .mosetta/publish.json -> project "${chosenSite}" (${resolvedSiteUrl ?? resolvedCabinet})`);
  const mismatch = packageTargetMismatch(pkg, nextEntry);
  if (mismatch) {
    log(packageMismatchWarning(mismatch));
  }
  return {
    linked: true,
    target,
    project: chosenSite,
    site: chosenSite,
    paletteId: nextEntry.paletteId ?? resolvedPaletteId,
    entry: nextEntry,
    ...(createdSite ? { created: createdSite } : {}),
    ...(mismatch ? { packageMismatch: mismatch } : {}),
  };
}

/** where the CLI keeps what is the person's: `$MOSETTA_CONFIG_DIR`, or `~/.config/mosetta` */
export function configDir(env = process.env) {
  if (env.MOSETTA_CONFIG_DIR) return env.MOSETTA_CONFIG_DIR;
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'mosetta');
}

export const installationOf = originOf;

/** Project metadata may select a known installation, but only the user can trust a new one. */
export function loginTargetOf(root, target, overrides = {}, env = process.env) {
  const { cabinet } = publishTargetOf(root, target, { ...overrides, env, defaultToCloud: true });
  if (!overrides.cabinet && !env.MOSETTA_CABINET && !knownApiForCabinet(cabinet)) {
    const saved = readCredential(credentialPath(configDir(env), cabinet));
    if (saved?.installation !== cabinet || !saved.destinations?.includes(cabinet)) {
      throw new Error('login: confirm the custom installation with --cabinet or MOSETTA_CABINET');
    }
  }
  const api = overrides.api || env.MOSETTA_API;
  const authOrigins = overrides.authOrigins?.length ? overrides.authOrigins
    : (env.MOSETTA_AUTH_ORIGINS ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  return { cabinet, api, authOrigins };
}

/**
 * A current pass from the environment or the new OAuth store; legacy credential files are ignored.
 * @param {string} cabinet
 * @param {{ env?: NodeJS.ProcessEnv, dir?: string, now?: (() => number) | Date, fetchImpl?: typeof fetch, destination?: string, authOrigins?: string[], lockOptions?: any }} [options]
 */
export async function tokenFor(cabinet, { env = process.env, dir = configDir(env), now = () => Date.now(), fetchImpl = fetch,
  destination = cabinet, authOrigins, lockOptions } = {}) {
  const clock = typeof now === 'function' ? now : () => now.getTime();
  return currentToken(cabinet, { env, dir, now: clock, fetchImpl, destination, authOrigins, lockOptions });
}

export function forget(cabinet, { dir = configDir() } = {}) {
  return forgetCredential(credentialPath(dir, installationOf(cabinet)));
}

export function openInBrowser(url) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch { /* no browser here — the printed address is enough */ }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function login(cabinet, { label = `Mosetta CLI on ${os.hostname()}`, fetchImpl = fetch, sleep = pause,
  open = openInBrowser, log = (line) => console.log(line), dir = configDir(), now = () => Date.now(), api = '', authOrigins = /** @type {string[]} */ ([]), allowOrigins = /** @type {string[]} */ ([]) } = {}) {
  const metadata = await discover(cabinet, fetchImpl);
  const resolvedApi = api ? originOf(api) : await discoverSiblingApi(metadata.installation, metadata.issuer, fetchImpl);
  const destinations = [...new Set([metadata.installation, ...(resolvedApi ? [resolvedApi] : []), ...authOrigins.map(originOf), ...allowOrigins.map(originOf)])];
  log('Allowed destinations: ' + destinations.join(', '));
  const file = credentialPath(dir, metadata.installation);
  const record = await deviceLogin(metadata, { label, fetchImpl, log, open, sleep, now,
    destinations, registrationFile: file + '.client' });
  await withCredentialLock(file, () => writeCredential(file, record));
  log(`Connected to ${metadata.issuer}. This program connection ends on ${new Date(record.sessionExpiresAt).toISOString().slice(0, 10)}.`);
  log(`Manage or revoke this connection at ${metadata.issuer}/account`);
  return {
    issuer: metadata.issuer,
    expiresAt: new Date(record.sessionExpiresAt).toISOString(),
    ...(resolvedApi ? { api: resolvedApi } : {}),
  };
}
