// Site URL normalization and cabinet/api/code inference for `mosetta link`, `create-mosetta --site`, and `mosetta dev --site`.
import { readPublishConfig } from './login.mjs';

const INFRA_SUBDOMAINS = new Set(['platform', 'api', 'auth', 'code', 'cdn']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const KNOWN_PROJECTS_DOMAINS = {
  'mosetta.app': {
    cabinet: 'https://platform.mosetta.org',
    api: 'https://api.mosetta.org',
    codeOrigin: 'https://code.mosetta.org',
  },
  'mosetta.dev': {
    cabinet: 'https://platform.mosetta.dev',
    api: 'https://api.mosetta.dev',
    codeOrigin: 'https://code.mosetta.dev',
  },
  'mosetta.link': {
    cabinet: 'https://platform.mosetta.link',
    api: 'https://api.mosetta.link',
    codeOrigin: 'https://code.mosetta.link',
  },
};

/** Returns true when `value` looks like an explicit HTTP(S) site URL rather than a bare site name. */
export function isSiteUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

/**
 * Parses a full Mosetta site URL (e.g. `https://demo.mosetta.link`, `https://demo.mosetta.dev`,
 * `https://demo.mosetta.app`, or a local loopback test host `http://127.0.0.1:4321`) into its
 * normalized origin, subdomain, and inferred platform/API/code origins.
 */
export function parseSiteTargetUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('site: expected a site URL (e.g. https://my-site.mosetta.link)');
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`site: invalid site URL "${raw}"`);
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLocal = LOOPBACK_HOSTS.has(hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error(`site: "${raw}" must use https:// (http:// is allowed only for localhost/127.0.0.1)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('site: site URL must not include embedded credentials');
  }
  const siteOrigin = parsed.origin;
  const port = parsed.port ? `:${parsed.port}` : '';

  if (isLocal) {
    return {
      siteOrigin,
      subdomain: 'local-remote',
      cabinet: null,
      api: null,
      codeOrigin: null,
      isLoopback: true,
    };
  }

  for (const [domain, endpoints] of Object.entries(KNOWN_PROJECTS_DOMAINS)) {
    const suffix = `.${domain}`;
    if (hostname.endsWith(suffix)) {
      const sub = hostname.slice(0, -suffix.length);
      if (sub && !sub.includes('.') && !INFRA_SUBDOMAINS.has(sub) && SUBDOMAIN_RE.test(sub)) {
        return {
          siteOrigin,
          subdomain: sub,
          cabinet: endpoints.cabinet,
          api: endpoints.api,
          codeOrigin: endpoints.codeOrigin,
          isLoopback: false,
        };
      }
    }
  }

  const parts = hostname.split('.');
  if (parts.length >= 3 && !INFRA_SUBDOMAINS.has(parts[0]) && SUBDOMAIN_RE.test(parts[0])) {
    const sub = parts[0];
    const baseDomain = parts.slice(1).join('.');
    return {
      siteOrigin,
      subdomain: sub,
      cabinet: `${parsed.protocol}//platform.${baseDomain}${port}`,
      api: `${parsed.protocol}//api.${baseDomain}${port}`,
      codeOrigin: `${parsed.protocol}//code.${baseDomain}${port}`,
      isLoopback: false,
    };
  }

  return {
    siteOrigin,
    subdomain: parts[0] && SUBDOMAIN_RE.test(parts[0]) ? parts[0] : 'site',
    cabinet: null,
    api: null,
    codeOrigin: null,
    isLoopback: false,
  };
}

function inferSiteOriginFromEntry(subdomain, cabinet) {
  if (!subdomain || !cabinet) return null;
  try {
    const url = new URL(cabinet);
    const host = url.hostname.toLowerCase();
    const port = url.port ? `:${url.port}` : '';
    if (host === 'platform.mosetta.org') return `https://${subdomain}.mosetta.app`;
    if (host.startsWith('platform.')) {
      return `${url.protocol}//${subdomain}.${host.slice('platform.'.length)}${port}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves the linked remote site target for `mosetta dev --site <url>` or `.mosetta/publish.json#targets.<target>.siteUrl`.
 * Returns `null` when neither `--site` nor a linked `siteUrl` is configured.
 * @param {string} root
 * @param {{ site?: string, target?: string, cabinet?: string, api?: string }} [options]
 */
export function resolveLinkedSiteTarget(root, { site, target = 'default', cabinet, api } = {}) {
  const { config } = readPublishConfig(root);
  const entry = config.targets?.[target] ?? null;

  if (typeof site === 'string' && site.trim()) {
    const trimmed = site.trim();
    if (isSiteUrl(trimmed)) {
      const parsed = parseSiteTargetUrl(trimmed);
      const sameEntry = entry?.siteUrl === parsed.siteOrigin ? entry : null;
      return {
        siteOrigin: parsed.siteOrigin,
        subdomain: parsed.subdomain,
        cabinet: cabinet ?? parsed.cabinet ?? sameEntry?.cabinet ?? null,
        api: api ?? parsed.api ?? sameEntry?.api ?? null,
        codeOrigin: parsed.codeOrigin,
      };
    }
    const resolvedCabinet = cabinet ?? entry?.cabinet ?? null;
    const inferredOrigin = entry?.siteUrl && (entry.project === trimmed || entry.site === trimmed)
      ? entry.siteUrl
      : inferSiteOriginFromEntry(trimmed, resolvedCabinet);
    if (!inferredOrigin) {
      throw new Error(`dev: cannot resolve site URL for "${trimmed}" — pass a full URL (e.g. --site https://${trimmed}.mosetta.link)`);
    }
    const parsed = parseSiteTargetUrl(inferredOrigin);
    return {
      siteOrigin: parsed.siteOrigin,
      subdomain: trimmed,
      cabinet: resolvedCabinet ?? parsed.cabinet,
      api: api ?? entry?.api ?? parsed.api,
      codeOrigin: parsed.codeOrigin,
    };
  }

  if (typeof entry?.siteUrl === 'string' && entry.siteUrl.trim()) {
    const parsed = parseSiteTargetUrl(entry.siteUrl.trim());
    return {
      siteOrigin: parsed.siteOrigin,
      subdomain: typeof entry.project === 'string' && entry.project.trim() ? entry.project.trim() : parsed.subdomain,
      cabinet: cabinet ?? entry.cabinet ?? parsed.cabinet,
      api: api ?? entry.api ?? parsed.api,
      codeOrigin: parsed.codeOrigin,
    };
  }

  return null;
}
