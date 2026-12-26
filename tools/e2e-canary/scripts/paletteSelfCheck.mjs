#!/usr/bin/env node
// Reusable post-deploy self-check for Mosetta staging projects and tile palettes.
// Verifies homepage HTTP 200, /.well-known/mosetta-catalog.json discovery, catalog index.json,
// release manifest, all declared icon/cover assets, and optional Workbench extension presence
// on a staging showcase site (e.g. docs) when E2E_SIGN_IN_SECRET is available.
//
// Strictly stage-only (stage-vps / stage-cf): fails closed on prod or unknown targets.
import { pathToFileURL } from 'node:url';

const STAGE_DOMAINS = Object.freeze({
  'stage-cf': 'mosetta.dev',
  'stage-vps': 'mosetta.link',
});

export const WELL_KNOWN_CATALOG_PATH = '/.well-known/mosetta-catalog.json';

/** Permanent system projects deployed on staging installations (stage-vps / stage-cf). */
export const STAGE_FLEET_PROJECTS = Object.freeze([
  { subdomain: 'platform', palette: '@mosetta/platform', requireAssets: false },
  { subdomain: 'docs', palette: '@mosetta/docs', requireAssets: true },
  { subdomain: 'landing', palette: '@mosetta/landing', requireAssets: false },
  { subdomain: 'assistant', palette: '@mosetta/assistant', requireAssets: true },
  { subdomain: 'editor', palette: '@mosetta/editor', requireAssets: false },
  { subdomain: 'media', palette: '@mosetta/media-library', requireAssets: true },
  { subdomain: 'telemetry', palette: '@mosetta/telemetry', requireAssets: true },
  { subdomain: 'forge', palette: '@mosetta/forge', requireAssets: true },
  { subdomain: 'experiments', palette: '@mosetta/experiments', requireAssets: false },
  { subdomain: 'ui-kit', palette: '@mosetta/ui-kit-react', requireAssets: true },
  { subdomain: 'blog-kit', palette: '@mosetta/blog-kit', requireAssets: true },
  { subdomain: 'i18n-kit', palette: '@mosetta/i18n-kit', requireAssets: true },
]);

/** Mandatory Workbench sidebar links expected on permanent showcase sites (docs, landing). */
export const WORKBENCH_REQUIRED_TABS = Object.freeze([
  { testId: 'workbench-nav-home', label: 'Home' },
  { testId: 'workbench-nav-pages', label: 'Pages' },
  { testId: 'workbench-nav-prefabs', label: 'Prefabs' },
  { testId: 'workbench-nav-memory', label: 'Memory' },
  { testId: 'workbench-nav-api', label: 'API' },
  { testId: 'workbench-nav-actions', label: 'Server actions' },
  { testId: 'workbench-nav-distributions', label: 'Tile palettes' },
  { testId: 'workbench-nav-media', label: 'Media' },
  { testId: 'workbench-nav-telemetry', label: 'Telemetry' },
  { testId: 'workbench-nav-assistant', label: 'Assistant' },
]);

export function resolveStageDomain(target) {
  const normalized = (target ?? '').trim().toLowerCase();
  const domain = STAGE_DOMAINS[normalized];
  if (!domain) {
    throw new Error(`Unsupported stage target "${target}" (expected "stage-cf" or "stage-vps"; prod is disallowed)`);
  }
  return domain;
}

export function resolveAssetUrl(catalogBase, namespace, version, explicitUrl, relativePath) {
  if (typeof explicitUrl === 'string' && explicitUrl.trim()) return explicitUrl.trim();
  if (typeof relativePath === 'string' && relativePath.trim()) {
    const base = catalogBase.endsWith('/') ? catalogBase : `${catalogBase}/`;
    return `${base}${namespace}@${version}/${relativePath.trim()}`;
  }
  return null;
}

async function checkUrlOk(url, fetchImpl, label) {
  let response = await fetchImpl(url, {
    method: 'HEAD',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 405) {
    await response.body?.cancel().catch(() => {});
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  }
  await response.body?.cancel().catch(() => {});
  if (response.status !== 200) {
    throw new Error(`${label} returned HTTP ${response.status}: ${url}`);
  }
  return { url, status: response.status, contentType: response.headers.get('content-type') ?? '' };
}

/**
 * Verify a project's public /.well-known/mosetta-catalog.json discovery document,
 * its catalog index.json, latest release manifest, and all declared icon/cover assets.
 */
export async function verifyProjectCatalog({
  origin,
  project,
  expectedPalette = null,
  expectedVersion = null,
  requireAssets = false,
  fetchImpl = fetch,
  retries = 1,
  retryDelayMs = 2_000,
}) {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const discoveryUrl = `${cleanOrigin}${WELL_KNOWN_CATALOG_PATH}`;
  let lastError = null;

  for (let attempt = 1; attempt <= Math.max(1, retries); attempt += 1) {
    try {
      const discRes = await fetchImpl(discoveryUrl, {
        headers: { 'cache-control': 'no-cache' },
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      if (discRes.status !== 200) {
        await discRes.body?.cancel().catch(() => {});
        throw new Error(`Discovery ${discoveryUrl} returned HTTP ${discRes.status}`);
      }
      const discovery = await discRes.json();
      if (!discovery || typeof discovery !== 'object' || discovery.version !== 1) {
        throw new Error(`Discovery ${discoveryUrl} returned invalid version: ${JSON.stringify(discovery?.version)}`);
      }
      if (project && discovery.project !== project) {
        throw new Error(`Discovery ${discoveryUrl} project mismatch: expected "${project}", got "${discovery.project}"`);
      }
      if (typeof discovery.catalog !== 'string' || !/^https?:\/\//.test(discovery.catalog)) {
        throw new Error(`Discovery ${discoveryUrl} missing valid catalog URL`);
      }
      if (!Array.isArray(discovery.palettes) || discovery.palettes.length === 0) {
        throw new Error(`Discovery ${discoveryUrl} has empty palettes list`);
      }

      const catalogBase = discovery.catalog.endsWith('/') ? discovery.catalog : `${discovery.catalog}/`;
      const indexUrl = new URL('index.json', catalogBase).href;
      const idxRes = await fetchImpl(indexUrl, {
        headers: { 'cache-control': 'no-cache' },
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      if (idxRes.status !== 200) {
        await idxRes.body?.cancel().catch(() => {});
        throw new Error(`Catalog index ${indexUrl} returned HTTP ${idxRes.status}`);
      }
      const index = await idxRes.json();
      const palettes = index?.palettes;
      if (!palettes || typeof palettes !== 'object' || Object.keys(palettes).length === 0) {
        throw new Error(`Catalog index ${indexUrl} has no palettes`);
      }
      if (expectedPalette && !Object.hasOwn(palettes, expectedPalette)) {
        throw new Error(`Catalog index ${indexUrl} is missing expected palette "${expectedPalette}"`);
      }

      const checkedPalettes = [];
      for (const [namespace, entry] of Object.entries(palettes)) {
        if (!entry || typeof entry !== 'object') {
          throw new Error(`Catalog entry "${namespace}" in ${indexUrl} is invalid`);
        }
        const latest = entry.latest;
        const versions = entry.versions;
        if (typeof latest !== 'string' || !latest.trim()) {
          throw new Error(`Catalog entry "${namespace}" in ${indexUrl} has missing latest version`);
        }
        if (!Array.isArray(versions) || versions.length === 0 || !versions.includes(latest)) {
          throw new Error(`Catalog entry "${namespace}" in ${indexUrl} has invalid versions list for latest "${latest}"`);
        }
        if (expectedVersion && (!expectedPalette || namespace === expectedPalette) && latest !== expectedVersion) {
          throw new Error(`Catalog entry "${namespace}" latest is "${latest}", expected "${expectedVersion}"`);
        }

        const manifestUrl = `${catalogBase}${namespace}@${latest}/manifest.json`;
        await checkUrlOk(manifestUrl, fetchImpl, `${namespace}@${latest} manifest`);

        const iconUrl = resolveAssetUrl(catalogBase, namespace, latest, entry.iconUrl, entry.icon);
        const coverUrl = resolveAssetUrl(catalogBase, namespace, latest, entry.coverUrl, entry.cover);
        const needsAssets = requireAssets && (!expectedPalette || namespace === expectedPalette);
        if (needsAssets && !iconUrl) {
          throw new Error(`Palette "${namespace}@${latest}" is missing required iconUrl/icon`);
        }
        if (needsAssets && !coverUrl) {
          throw new Error(`Palette "${namespace}@${latest}" is missing required coverUrl/cover`);
        }

        const assetsChecked = [];
        if (iconUrl) {
          await checkUrlOk(iconUrl, fetchImpl, `${namespace}@${latest} iconUrl`);
          assetsChecked.push({ kind: 'icon', url: iconUrl });
        }
        if (coverUrl) {
          await checkUrlOk(coverUrl, fetchImpl, `${namespace}@${latest} coverUrl`);
          assetsChecked.push({ kind: 'cover', url: coverUrl });
        }
        checkedPalettes.push({ namespace, latest, versionsCount: versions.length, assetsChecked });
      }

      return { discoveryUrl, indexUrl, catalogBase, palettes: checkedPalettes };
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  throw lastError;
}

/** Verify that the project's public homepage returns HTTP 200 with non-empty HTML. */
export async function verifyHomepage({ origin, fetchImpl = fetch }) {
  const url = `${origin.replace(/\/+$/, '')}/`;
  const response = await fetchImpl(url, {
    headers: { 'cache-control': 'no-cache' },
    redirect: 'follow',
    signal: AbortSignal.timeout(25_000),
  });
  const body = await response.text();
  if (response.status !== 200) {
    throw new Error(`Homepage ${url} returned HTTP ${response.status}`);
  }
  if (!body.trim()) {
    throw new Error(`Homepage ${url} returned an empty body`);
  }
  return { url, status: response.status, bytes: body.length };
}

class OriginCookieJar {
  #byOrigin = new Map();

  store(origin, headers) {
    const raw = typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
    if (!raw.length) return;
    let map = this.#byOrigin.get(origin);
    if (!map) {
      map = new Map();
      this.#byOrigin.set(origin, map);
    }
    for (const cookie of raw) {
      const parts = cookie.split(';').map((s) => s.trim());
      const pair = parts[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = parts.slice(1).some((attr) => /^max-age=0$/i.test(attr));
      if (!value || expired) map.delete(name);
      else map.set(name, value);
    }
  }

  headerFor(origin) {
    const map = this.#byOrigin.get(origin);
    if (!map || map.size === 0) return '';
    return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

/**
 * Verify that a Workbench extension route is registered on a showcase site (unauthenticated)
 * and, when E2E_SIGN_IN_SECRET is available, sign in via /e2e/sign-in and verify HTTP 200
 * on /workbench and the target route plus presence of the extension marker.
 */
export async function verifyWorkbenchExtension({
  target,
  site,
  route,
  navTestId = null,
  extensionMarker = null,
  email = 'testowner@mosetta.dev',
  secret = '',
  fetchImpl = fetch,
}) {
  const domain = resolveStageDomain(target);
  const siteOrigin = `https://${site}.${domain}`;
  const authOrigin = `https://auth.${domain}`;

  // 1. Unauthenticated project metadata check: confirms the route is published on the site.
  const projectRes = await fetchImpl(`${siteOrigin}/__mosetta__/project`, {
    headers: { 'cache-control': 'no-cache' },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (projectRes.status !== 200) {
    await projectRes.body?.cancel().catch(() => {});
    throw new Error(`${siteOrigin}/__mosetta__/project returned HTTP ${projectRes.status}`);
  }
  const projectInfo = await projectRes.json();
  if (route) {
    const pages = Array.isArray(projectInfo?.pages) ? projectInfo.pages : [];
    const hasRoute = pages.some((page) => page?.pattern === route);
    if (!hasRoute) {
      throw new Error(`${siteOrigin} is missing expected Workbench route "${route}" in /__mosetta__/project`);
    }
  }

  const trimmedSecret = (secret ?? '').trim();
  if (!trimmedSecret) {
    return {
      siteOrigin,
      route,
      routeRegistered: true,
      authChecked: false,
      skippedReason: 'E2E_SIGN_IN_SECRET is not set',
    };
  }

  // 2. Authenticated stage check via POST /e2e/sign-in + pure-HTTP SSO cookie bounce.
  const jar = new OriginCookieJar();
  const signInRes = await fetchImpl(`${authOrigin}/e2e/sign-in`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${trimmedSecret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ email }),
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
  await signInRes.body?.cancel().catch(() => {});
  if (signInRes.status !== 200) {
    throw new Error(`Stage POST ${authOrigin}/e2e/sign-in failed with HTTP ${signInRes.status}`);
  }
  jar.store(authOrigin, signInRes.headers);

  let currentUrl = `${siteOrigin}/__mosetta__/identity/start?return=${encodeURIComponent('/workbench')}`;
  for (let hop = 0; hop < 12; hop += 1) {
    const currentOrigin = new URL(currentUrl).origin;
    if (currentOrigin !== siteOrigin && currentOrigin !== authOrigin) {
      throw new Error(`SSO bounce redirected to unexpected origin ${currentOrigin}`);
    }
    const cookieHeader = jar.headerFor(currentOrigin);
    const res = await fetchImpl(currentUrl, {
      headers: cookieHeader ? { cookie: cookieHeader } : {},
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    jar.store(currentOrigin, res.headers);
    await res.body?.cancel().catch(() => {});
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`SSO bounce redirect ${res.status} without Location`);
      currentUrl = new URL(loc, currentUrl).href;
      if (currentUrl.startsWith(`${siteOrigin}/workbench`)) break;
      continue;
    }
    break;
  }

  const siteCookie = jar.headerFor(siteOrigin);
  const htmlHeaders = siteCookie
    ? { accept: 'text/html,*/*', cookie: siteCookie, 'cache-control': 'no-cache' }
    : { accept: 'text/html,*/*', 'cache-control': 'no-cache' };
  const workbenchRes = await fetchImpl(`${siteOrigin}/workbench`, {
    headers: htmlHeaders,
    redirect: 'manual',
    signal: AbortSignal.timeout(25_000),
  });
  const workbenchHtml = await workbenchRes.text();
  if (workbenchRes.status !== 200) {
    throw new Error(`Authenticated GET ${siteOrigin}/workbench returned HTTP ${workbenchRes.status}: ${workbenchHtml.slice(0, 200).trim()}`);
  }
  if (navTestId || extensionMarker) {
    const hasNav = navTestId ? workbenchHtml.includes(navTestId) : false;
    const hasMarker = extensionMarker ? workbenchHtml.includes(extensionMarker) : false;
    if (!hasNav && !hasMarker) {
      throw new Error(
        `${siteOrigin}/workbench HTML did not include expected extension markers (${[navTestId, extensionMarker].filter(Boolean).join(' or ')})`,
      );
    }
  }

  if (route) {
    const routeRes = await fetchImpl(`${siteOrigin}${route}`, {
      headers: htmlHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    const routeHtml = await routeRes.text();
    if (routeRes.status !== 200) {
      throw new Error(`Authenticated GET ${siteOrigin}${route} returned HTTP ${routeRes.status}: ${routeHtml.slice(0, 200).trim()}`);
    }
    if (!routeHtml.trim()) {
      throw new Error(`Authenticated GET ${siteOrigin}${route} returned an empty body`);
    }
  }

  return {
    siteOrigin,
    route,
    routeRegistered: true,
    authChecked: true,
    skippedReason: null,
  };
}

export function parseCliArgs(argv) {
  const args = {
    stage: '',
    project: '',
    palette: null,
    version: null,
    requireAssets: false,
    workbenchSite: null,
    workbenchRoute: null,
    workbenchNav: null,
    workbenchExtension: null,
    retries: 5,
    retryDelayMs: 2_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };
    if (flag === '--stage') args.stage = next();
    else if (flag === '--project') args.project = next();
    else if (flag === '--palette') args.palette = next();
    else if (flag === '--version') args.version = next();
    else if (flag === '--require-assets') args.requireAssets = true;
    else if (flag === '--workbench-site') args.workbenchSite = next();
    else if (flag === '--workbench-route') args.workbenchRoute = next();
    else if (flag === '--workbench-nav') args.workbenchNav = next();
    else if (flag === '--workbench-extension') args.workbenchExtension = next();
    else if (flag === '--retries') args.retries = Number.parseInt(next(), 10);
    else if (flag === '--retry-delay-ms') args.retryDelayMs = Number.parseInt(next(), 10);
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!args.stage || !args.project) {
    throw new Error('Usage: paletteSelfCheck.mjs --stage <stage-cf|stage-vps> --project <subdomain> [--palette <pkg>] [--version <semver>] [--require-assets] [--workbench-site <subdomain> --workbench-route <path> --workbench-nav <testId> --workbench-extension <marker>]');
  }
  return args;
}

export async function runPaletteSelfCheck(options, { env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const domain = resolveStageDomain(options.stage);
  const origin = `https://${options.project}.${domain}`;

  const home = await verifyHomepage({ origin, fetchImpl });
  log(`[self-check] Homepage OK: ${home.url} (HTTP ${home.status}, ${home.bytes} bytes)`);

  const catalog = await verifyProjectCatalog({
    origin,
    project: options.project,
    expectedPalette: options.palette,
    expectedVersion: options.version,
    requireAssets: options.requireAssets,
    fetchImpl,
    retries: options.retries,
    retryDelayMs: options.retryDelayMs,
  });
  for (const item of catalog.palettes) {
    const assetSummary = item.assetsChecked.map((a) => `${a.kind}=200`).join(', ') || 'no-assets';
    log(`[self-check] Catalog OK: ${item.namespace}@${item.latest} (${item.versionsCount} versions, ${assetSummary})`);
  }

  let workbench = null;
  if (options.workbenchSite) {
    workbench = await verifyWorkbenchExtension({
      target: options.stage,
      site: options.workbenchSite,
      route: options.workbenchRoute,
      navTestId: options.workbenchNav,
      extensionMarker: options.workbenchExtension,
      email: env.E2E_FLEET_EMAIL?.trim() || 'testowner@mosetta.dev',
      secret: env.E2E_SIGN_IN_SECRET ?? '',
      fetchImpl,
    });
    if (workbench.authChecked) {
      log(`[self-check] Workbench OK: ${workbench.siteOrigin}${workbench.route || '/workbench'} (authenticated)`);
    } else {
      log(`[self-check] Workbench route registered on ${workbench.siteOrigin}; skipping authenticated check (${workbench.skippedReason})`);
    }
  }

  return { origin, home, catalog, workbench };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseCliArgs(process.argv.slice(2));
  await runPaletteSelfCheck(options);
}
