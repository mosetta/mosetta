/**
 * Read-only environment readiness checks for `mosetta doctor --env <url>`.
 * Never mutates remote state and never prints secret or token values.
 */
import { installationOf, tokenFor } from './login.mjs';

const REQUEST_TIMEOUT_MS = 10_000;
const ASSET_PLACEHOLDER_RE = /\b(?:placeholder|todo:\s*replace|stub asset)\b/i;

function normalizeEnvDomain(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) throw new Error('doctor: --env requires a URL (e.g. https://mosetta.dev)');
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  const scheme = parsed.protocol === 'http:' ? 'http' : 'https';
  const host = parsed.hostname.toLowerCase().replace(/^(?:platform|auth|api|code|cdn)\./, '');
  const port = parsed.port ? `:${parsed.port}` : '';
  return { scheme, domain: host, port };
}

function surfaceUrlsOf({ scheme, domain, port }) {
  const mk = (sub) => `${scheme}://${sub ? `${sub}.` : ''}${domain}${port}`;
  return {
    landing: mk(''),
    platform: mk('platform'),
    cabinet: mk('platform'),
    api: mk('api'),
    auth: mk('auth'),
    code: mk('code'),
    cdn: mk('cdn'),
    docs: mk('docs'),
  };
}

async function timedFetch(fetchImpl, url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function checkSurfaces(fetchImpl, urls) {
  const probes = [
    { name: 'landing', url: `${urls.landing}/` },
    { name: 'platform/cabinet', url: `${urls.platform}/` },
    { name: 'api', url: `${urls.api}/.well-known/oauth-protected-resource` },
    { name: 'auth', url: `${urls.auth}/.well-known/oauth-authorization-server` },
  ];
  const failures = [];
  const okNames = [];
  const htmlBySurface = new Map();

  for (const probe of probes) {
    try {
      const res = await timedFetch(fetchImpl, probe.url, { redirect: 'follow' });
      const text = await res.text();
      if (res.status >= 500 || res.status === 404) {
        failures.push(`${probe.name} (HTTP ${res.status})`);
      } else {
        okNames.push(`${probe.name}:${res.status}`);
        if (probe.name === 'landing' || probe.name === 'platform/cabinet') {
          htmlBySurface.set(probe.name, { base: probe.url, html: text });
        }
      }
    } catch (err) {
      failures.push(`${probe.name} (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  return {
    htmlBySurface,
    check: failures.length === 0
      ? { id: 'surfaces', status: 'pass', message: `all core surfaces reachable (${okNames.join(', ')})` }
      : {
        id: 'surfaces',
        status: 'fail',
        message: `unreachable or failing surfaces: ${failures.join('; ')}`,
        hint: 'Verify DNS records, TLS certificates, and running edge/worker deployments.',
      },
  };
}

function extractAssetUrls(html, baseUrl) {
  const found = new Set();
  const scriptRe = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
  const linkRe = /<link\b[^>]*\brel=["'][^"']*stylesheet[^"']*["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
  const linkRevRe = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["'][^"']*stylesheet[^"']*["'][^>]*>/gi;
  for (const re of [scriptRe, linkRe, linkRevRe]) {
    let match;
    while ((match = re.exec(html)) !== null) {
      try {
        const resolved = new URL(match[1], baseUrl);
        if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
          found.add(resolved.href);
        }
      } catch {
        // safe: ignore malformed asset reference
      }
    }
  }
  return [...found];
}

async function checkLiveAssets(fetchImpl, htmlBySurface, domain) {
  const candidates = [];
  const seen = new Set();
  for (const { base, html } of htmlBySurface.values()) {
    for (const href of extractAssetUrls(html, base)) {
      if (seen.has(href)) continue;
      seen.add(href);
      if (new URL(href).hostname.endsWith(domain)) candidates.push(href);
    }
  }
  const toProbe = candidates.slice(0, 8);
  if (toProbe.length === 0) {
    return {
      id: 'assets',
      status: 'warn',
      message: 'no first-party script/style asset URLs found in landing/platform HTML',
      hint: 'Verify system pages and palette bundles are flushed to this environment.',
    };
  }
  const bad = [];
  for (const assetUrl of toProbe) {
    try {
      const res = await timedFetch(fetchImpl, assetUrl, { headers: { accept: '*/*' } });
      const text = await res.text();
      if (res.status !== 200) {
        bad.push(`${assetUrl} (HTTP ${res.status})`);
      } else if (!text.trim() || /^\s*<!doctype\s+html/i.test(text) || ASSET_PLACEHOLDER_RE.test(text.slice(0, 512))) {
        bad.push(`${assetUrl} (empty or placeholder body)`);
      }
    } catch (err) {
      bad.push(`${assetUrl} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  if (bad.length > 0) {
    return {
      id: 'assets',
      status: 'fail',
      message: `broken or placeholder assets: ${bad.slice(0, 4).join('; ')}`,
      hint: 'Re-publish affected tile palettes and flush system pages.',
    };
  }
  return {
    id: 'assets',
    status: 'pass',
    message: `${toProbe.length} live script/style asset(s) returned 200 with real content`,
  };
}

async function checkOidcDiscovery(fetchImpl, urls) {
  try {
    const authRes = await timedFetch(fetchImpl, `${urls.auth}/.well-known/oauth-authorization-server`);
    if (!authRes.ok) {
      return {
        id: 'oidc',
        status: 'fail',
        message: `auth discovery returned HTTP ${authRes.status}`,
        hint: `Check ${urls.auth}/.well-known/oauth-authorization-server and auth worker config.`,
      };
    }
    const authMeta = await authRes.json();
    const jwksRes = await timedFetch(fetchImpl, `${urls.auth}/.well-known/jwks.json`);
    const jwks = jwksRes.ok ? await jwksRes.json() : null;
    if (!authMeta?.issuer || !Array.isArray(jwks?.keys) || jwks.keys.length === 0) {
      return {
        id: 'oidc',
        status: 'fail',
        message: 'auth discovery or JWKS is incomplete (missing issuer or signing keys)',
        hint: 'Verify IDENTITY_SIGNING_KEYS and IDENTITY_ACTIVE_KID on auth service.',
      };
    }
    const startRes = await timedFetch(fetchImpl, `${urls.auth}/start`, { redirect: 'manual' });
    const location = startRes.headers.get('location');
    if (startRes.status >= 300 && startRes.status < 400 && location) {
      const upstreamOrigin = new URL(location).origin;
      const upstreamRes = await timedFetch(fetchImpl, `${upstreamOrigin}/.well-known/openid-configuration`);
      if (!upstreamRes.ok) {
        return {
          id: 'oidc',
          status: 'fail',
          message: `upstream OIDC discovery at ${upstreamOrigin} returned HTTP ${upstreamRes.status}`,
          hint: 'Verify OIDC_ISSUER and upstream IdP (Pocket ID / WorkOS) health.',
        };
      }
      const upstream = await upstreamRes.json();
      if (!upstream?.issuer || !upstream?.authorization_endpoint) {
        return {
          id: 'oidc',
          status: 'fail',
          message: `upstream OIDC discovery at ${upstreamOrigin} is missing required fields`,
          hint: 'Check upstream OIDC provider configuration.',
        };
      }
      return {
        id: 'oidc',
        status: 'pass',
        message: `auth JWKS (${jwks.keys.length} key) + upstream OIDC discovery valid (${upstream.issuer})`,
      };
    }
    return {
      id: 'oidc',
      status: 'warn',
      message: `auth JWKS valid, but /start returned HTTP ${startRes.status} without redirect`,
      hint: 'Verify OIDC_ISSUER / OIDC_CLIENT_ID / OIDC_CLIENT_SECRET.',
    };
  } catch (err) {
    return {
      id: 'oidc',
      status: 'fail',
      message: `OIDC discovery check failed (${err instanceof Error ? err.message : String(err)})`,
      hint: 'Verify auth surface and upstream OIDC provider connectivity.',
    };
  }
}

async function checkBucketCors(fetchImpl, urls) {
  const targets = [
    { name: 'code', url: `${urls.code}/` },
    { name: 'cdn', url: `${urls.cdn}/` },
  ];
  const failures = [];
  const passed = [];
  for (const target of targets) {
    try {
      const res = await timedFetch(fetchImpl, target.url, {
        method: 'OPTIONS',
        headers: {
          origin: urls.platform,
          'access-control-request-method': 'GET',
        },
      });
      await res.arrayBuffer().catch(() => undefined);
      const allowOrigin = res.headers.get('access-control-allow-origin');
      if (allowOrigin === '*' || allowOrigin === urls.platform) {
        passed.push(`${target.name} (${allowOrigin})`);
      } else {
        failures.push(`${target.name} missing Access-Control-Allow-Origin (HTTP ${res.status})`);
      }
    } catch (err) {
      failures.push(`${target.name} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return failures.length === 0
    ? { id: 'cors', status: 'pass', message: `bucket CORS headers valid (${passed.join(', ')})` }
    : {
      id: 'cors',
      status: 'fail',
      message: `bucket CORS check failed: ${failures.join('; ')}`,
      hint: 'Verify CORS policy on code/cdn buckets (R2 or Caddy/Garage).',
    };
}

async function checkMigrations(fetchImpl, urls, token) {
  if (!token) {
    return {
      id: 'migrations',
      status: 'warn',
      message: 'operator token not provided (skipped authenticated /v1/operator/migrate inspect)',
      hint: 'Set MOSETTA_TOKEN or run `mosetta login` with an operator account to verify DB migrations.',
    };
  }
  try {
    const res = await timedFetch(fetchImpl, `${urls.api}/v1/operator/migrate`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    });
    if (res.status === 401 || res.status === 403) {
      return {
        id: 'migrations',
        status: 'warn',
        message: `operator migration inspect returned HTTP ${res.status} (token lacks operator permission)`,
        hint: 'Use a token with @mosetta/cabinet.operate to inspect recordedMigrations.',
      };
    }
    if (!res.ok) {
      return {
        id: 'migrations',
        status: 'fail',
        message: `GET /v1/operator/migrate returned HTTP ${res.status}`,
        hint: 'Check API worker health and primary registry DB connectivity.',
      };
    }
    const body = await res.json();
    const recordedCount = Array.isArray(body?.recordedMigrations) ? body.recordedMigrations.length : 0;
    if (recordedCount > 0) {
      return { id: 'migrations', status: 'pass', message: `${recordedCount} recorded registry migration(s) verified` };
    }
    if (body?.ok === true && (Array.isArray(body?.ioOps) || Array.isArray(body?.creations))) {
      const pendingOps = (Array.isArray(body.ioOps) ? body.ioOps.length : 0)
        + (Array.isArray(body.creations) ? body.creations.length : 0);
      return {
        id: 'migrations',
        status: 'pass',
        message: `primary registry schema healthy (${pendingOps} pending operation(s))`,
      };
    }
    return {
      id: 'migrations',
      status: 'fail',
      message: 'unexpected response from GET /v1/operator/migrate',
      hint: 'Run POST /v1/operator/migrate against this environment.',
    };
  } catch (err) {
    return {
      id: 'migrations',
      status: 'fail',
      message: `migration check failed (${err instanceof Error ? err.message : String(err)})`,
      hint: 'Verify API gateway reachability.',
    };
  }
}

async function checkTelemetry(fetchImpl, urls) {
  const probeOrigins = [urls.docs, urls.platform];
  for (const origin of probeOrigins) {
    try {
      const res = await timedFetch(fetchImpl, `${origin}/__mosetta__/project`);
      if (!res.ok) continue;
      const body = await res.json();
      const rawTelemetry = typeof body?.capabilities?.telemetry === 'string'
        ? body.capabilities.telemetry
        : (typeof body?.telemetry === 'string' ? body.telemetry : '');
      const telemetryPath = rawTelemetry.trim();
      if (!telemetryPath) continue;
      const queryRes = await timedFetch(fetchImpl, `${origin}${telemetryPath}/query?limit=1`);
      await queryRes.arrayBuffer().catch(() => undefined);
      if (queryRes.status === 502 || queryRes.status === 503 || queryRes.status >= 500) {
        return {
          id: 'telemetry',
          status: 'fail',
          message: `telemetry endpoint ${origin}${telemetryPath}/query returned HTTP ${queryRes.status}`,
          hint: 'Check telemetry-ingest and ClickHouse health on all nodes.',
        };
      }
      return {
        id: 'telemetry',
        status: 'pass',
        message: `enabled at ${origin}${telemetryPath} (endpoint healthy, HTTP ${queryRes.status})`,
      };
    } catch {
      // safe: try next origin when docs subdomain is absent
    }
  }
  return {
    id: 'telemetry',
    status: 'pass',
    message: 'telemetry not advertised on probed surfaces (optional)',
  };
}

/** Runs read-only readiness diagnostics against a deployed Mosetta environment URL. */
export async function runEnvDoctor(envUrl, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const target = normalizeEnvDomain(envUrl);
  const urls = surfaceUrlsOf(target);

  let token = options.token?.trim() || env.MOSETTA_TOKEN?.trim() || null;
  if (!token && !options.skipStoredToken) {
    try {
      const saved = await tokenFor(installationOf(urls.platform), { dir: options.dir, env });
      token = saved?.token ?? null;
    } catch {
      // safe: anonymous doctor run continues without stored credentials
    }
  }

  const { htmlBySurface, check: surfacesCheck } = await checkSurfaces(fetchImpl, urls);
  const [assetsCheck, oidcCheck, corsCheck, migrationsCheck, telemetryCheck] = await Promise.all([
    checkLiveAssets(fetchImpl, htmlBySurface, target.domain),
    checkOidcDiscovery(fetchImpl, urls),
    checkBucketCors(fetchImpl, urls),
    checkMigrations(fetchImpl, urls, token),
    checkTelemetry(fetchImpl, urls),
  ]);

  const checks = [surfacesCheck, assetsCheck, oidcCheck, corsCheck, migrationsCheck, telemetryCheck];
  const ok = checks.every((check) => check.status !== 'fail');
  return {
    ok,
    readiness: ok ? 'ready' : 'not ready',
    env: `${target.scheme}://${target.domain}${target.port}`,
    checks,
  };
}
