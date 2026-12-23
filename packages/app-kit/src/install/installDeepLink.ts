/**
 * Pure validator, parser, and URL builder for Mosetta universal Install Deep-links.
 * Enforces HTTPS (or explicit localhost in dev), blocks open redirects, and normalizes catalog bases.
 */

export const WELL_KNOWN_CATALOG_PATH = '/.well-known/mosetta-catalog.json';
export const INSTALL_ROUTE_PATH = '/install';
export const WORKBENCH_PALETTES_NEW_PATH = '/workbench/palettes/new';

const PRIVATE_IPV4_RE = /^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.docker.internal'];
const RESERVED_SUBDOMAINS = new Set(['code', 'platform', 'api', 'auth', 'cdn', 'idp', 'www']);
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION_RE = /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-[0-9A-Za-z.-]{1,48})?$/;
const CATALOG_INDEX_SUFFIX = '/index.json';

export interface IInstallDeepLinkOptions {
  /** Allow `http://localhost` and `http://127.0.0.1` for local development and tests. */
  readonly allowLocalhost?: boolean;
}

export type TInstallLinkErrorCode
  = | 'MISSING_SOURCE'
    | 'INVALID_URL'
    | 'INSECURE_URL'
    | 'PRIVATE_HOST'
    | 'INVALID_PALETTE'
    | 'INVALID_VERSION';

export type TInstallUrlResult
  = | { readonly ok: true; readonly url: string }
    | { readonly ok: false; readonly code: Extract<TInstallLinkErrorCode, 'INVALID_URL' | 'INSECURE_URL' | 'PRIVATE_HOST'>; readonly message: string };

export interface IParsedInstallLink {
  readonly kind: 'from' | 'catalog';
  readonly from?: string;
  readonly catalog?: string;
  readonly palette?: string;
  readonly version?: string;
}

export type TInstallLinkParseResult
  = | { readonly ok: true; readonly link: IParsedInstallLink }
    | { readonly ok: false; readonly code: TInstallLinkErrorCode; readonly message: string };

export interface IBuildPlatformInstallUrlOptions extends IInstallDeepLinkOptions {
  readonly platformOrigin: string;
  readonly from?: string;
  readonly catalog?: string;
  readonly palette?: string;
  readonly version?: string;
}

export interface IBuildWorkbenchInstallUrlOptions extends IInstallDeepLinkOptions {
  readonly siteOrigin: string;
  readonly catalog: string;
  readonly palette?: string;
  readonly version?: string;
}

function normalizedHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

/** True for loopback development hostnames (`localhost`, `127.0.0.1`, `::1`, `*.localhost`). */
export function isLocalhostHost(hostname: string): boolean {
  const lower = normalizedHostname(hostname);
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower.endsWith('.localhost');
}

function isPrivateNetworkHost(hostname: string): boolean {
  const lower = normalizedHostname(hostname);
  if (!lower || lower === 'localhost' || lower === '::' || lower === '::1') return true;
  if (BLOCKED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (lower.includes(':')) {
    return lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('::ffff:');
  }
  if (!lower.includes('.')) return true;
  return PRIVATE_IPV4_RE.test(lower);
}

/** True when `value` is a valid npm-style Mosetta palette package name. */
export function isValidPaletteName(value: string): boolean {
  return value.length > 0 && value.length <= 128 && !value.includes('..') && PACKAGE_NAME_RE.test(value);
}

/** True when `value` is a valid semver release version. */
export function isValidReleaseVersion(value: string): boolean {
  return value.length > 0 && value.length <= 64 && VERSION_RE.test(value);
}

function parseAbsoluteHttpUrl(raw: string, options: IInstallDeepLinkOptions): { readonly ok: true; readonly parsed: URL } | Extract<TInstallUrlResult, { readonly ok: false }> {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('\\') || /[\r\n\t\0]/.test(trimmed)) {
    return { ok: false, code: 'INVALID_URL', message: 'Enter an absolute https:// URL' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // safe: malformed URL input is rejected cleanly
    return { ok: false, code: 'INVALID_URL', message: 'Enter a valid https:// URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'INVALID_URL', message: 'Install URL must not include embedded credentials' };
  }
  const allowDevLoopback = options.allowLocalhost === true && isLocalhostHost(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(allowDevLoopback && parsed.protocol === 'http:')) {
    return { ok: false, code: 'INSECURE_URL', message: 'Install URL must use https://' };
  }
  if (!allowDevLoopback && isPrivateNetworkHost(parsed.hostname)) {
    return { ok: false, code: 'PRIVATE_HOST', message: 'Private and local network addresses are not allowed' };
  }
  return { ok: true, parsed };
}

/** Validates an install source origin or site URL (`https://`, or `http://localhost` in dev). */
export function validateInstallOriginUrl(raw: string, options: IInstallDeepLinkOptions = {}): TInstallUrlResult {
  const checked = parseAbsoluteHttpUrl(raw, options);
  return checked.ok ? { ok: true, url: checked.parsed.origin } : checked;
}

/** Validates and normalizes a Mosetta tile catalog base URL (always ending with `/`). */
export function normalizeCatalogBaseUrl(raw: string, options: IInstallDeepLinkOptions = {}): TInstallUrlResult {
  const checked = parseAbsoluteHttpUrl(raw, options);
  if (!checked.ok) return checked;
  const { parsed } = checked;
  const rawPath = raw.trim().slice(raw.trim().indexOf(parsed.host) + parsed.host.length).split(/[?#]/, 1)[0] ?? '';
  if (rawPath.includes('%') || parsed.pathname.includes('%') || rawPath.split('/').includes('..')) {
    return { ok: false, code: 'INVALID_URL', message: 'Catalog URL path must not contain traversal or percent-encoding' };
  }
  parsed.search = '';
  parsed.hash = '';
  if (parsed.pathname.endsWith(CATALOG_INDEX_SUFFIX)) parsed.pathname = parsed.pathname.slice(0, -'index.json'.length);
  if (!parsed.pathname.endsWith('/')) parsed.pathname = `${parsed.pathname}/`;
  return { ok: true, url: parsed.toString() };
}

function searchParamsOf(input: string | URLSearchParams): URLSearchParams {
  if (input instanceof URLSearchParams) return input;
  const trimmed = input.trim();
  if (!trimmed) return new URLSearchParams();
  if (trimmed.startsWith('?')) return new URLSearchParams(trimmed);
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).searchParams;
    } catch {
      // safe: fall back to raw query parsing
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(trimmed);
}

function parseOptionalReleaseParams(params: URLSearchParams):
  | { readonly ok: true; readonly palette?: string; readonly version?: string }
  | Extract<TInstallLinkParseResult, { readonly ok: false }> {
  const rawPalette = params.get('palette')?.trim() ?? '';
  if (rawPalette && !isValidPaletteName(rawPalette)) {
    return { ok: false, code: 'INVALID_PALETTE', message: 'Invalid palette package name' };
  }
  const rawVersion = params.get('version')?.trim() ?? '';
  if (rawVersion && !isValidReleaseVersion(rawVersion)) {
    return { ok: false, code: 'INVALID_VERSION', message: 'Invalid release version' };
  }
  return {
    ok: true,
    ...(rawPalette ? { palette: rawPalette } : {}),
    ...(rawVersion ? { version: rawVersion } : {}),
  };
}

function resolveRawSources(params: URLSearchParams): { readonly rawFrom: string; readonly rawCatalog: string } {
  const rawFrom = params.get('from')?.trim() ?? '';
  const catalogParam = params.get('catalog')?.trim() ?? '';
  const legacyUrl = catalogParam === '1' ? (params.get('url')?.trim() ?? '') : '';
  const rawCatalog = catalogParam && catalogParam !== '1' ? catalogParam : legacyUrl;
  return { rawFrom, rawCatalog };
}

function validateLinkSources(
  rawFrom: string,
  rawCatalog: string,
  options: IInstallDeepLinkOptions,
): { readonly ok: true; readonly from?: string; readonly catalog?: string } | Extract<TInstallUrlResult, { readonly ok: false }> {
  const validFrom = rawFrom ? validateInstallOriginUrl(rawFrom, options) : null;
  if (validFrom && !validFrom.ok) return validFrom;
  const validCatalog = rawCatalog ? normalizeCatalogBaseUrl(rawCatalog, options) : null;
  if (validCatalog && !validCatalog.ok) return validCatalog;
  return {
    ok: true,
    ...(validFrom?.ok ? { from: validFrom.url } : {}),
    ...(validCatalog?.ok ? { catalog: validCatalog.url } : {}),
  };
}

/**
 * Parses and validates an install deep-link query (`?from=https://<project>.<domain>` or
 * `?catalog=https://<host>/...&palette=<name>[&version=<ver>]`).
 */
export function parseInstallDeepLink(
  input: string | URLSearchParams,
  options: IInstallDeepLinkOptions = {},
): TInstallLinkParseResult {
  const params = searchParamsOf(input);
  const { rawFrom, rawCatalog } = resolveRawSources(params);
  if (!rawFrom && !rawCatalog) {
    return { ok: false, code: 'MISSING_SOURCE', message: 'Specify a source project (?from=...) or catalog URL (?catalog=...)' };
  }
  const meta = parseOptionalReleaseParams(params);
  if (!meta.ok) return meta;
  const sources = validateLinkSources(rawFrom, rawCatalog, options);
  if (!sources.ok) return sources;
  return {
    ok: true,
    link: {
      kind: sources.catalog ? 'catalog' : 'from',
      ...(sources.from ? { from: sources.from } : {}),
      ...(sources.catalog ? { catalog: sources.catalog } : {}),
      ...(meta.palette ? { palette: meta.palette } : {}),
      ...(meta.version ? { version: meta.version } : {}),
    },
  };
}

/**
 * Derives the standard Mosetta project code catalog URL (`https://code.<domain>/projects/<subdomain>/`)
 * from a project site origin (`https://<subdomain>.<domain>`). Returns null for non-subdomain hosts.
 */
export function deriveProjectCatalogUrl(fromOrigin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(fromOrigin);
  } catch {
    // safe: non-URL inputs cannot derive a project catalog
    return null;
  }
  const labels = parsed.hostname.toLowerCase().split('.');
  if (labels.length < 3) return null;
  const [subdomain, ...rest] = labels;
  if (!subdomain || RESERVED_SUBDOMAINS.has(subdomain) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(subdomain)) {
    return null;
  }
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//code.${rest.join('.')}${port}/projects/${subdomain}/`;
}

/** Builds a validated `https://platform.<domain>/install?...` URL for palette showcase CTA buttons. */
export function buildPlatformInstallUrl(options: IBuildPlatformInstallUrlOptions): string | null {
  const platform = validateInstallOriginUrl(options.platformOrigin, options);
  if (!platform.ok) return null;
  const params = new URLSearchParams();
  if (options.from) {
    const from = validateInstallOriginUrl(options.from, options);
    if (!from.ok) return null;
    params.set('from', from.url);
  }
  if (options.catalog) {
    const catalog = normalizeCatalogBaseUrl(options.catalog, options);
    if (!catalog.ok) return null;
    params.set('catalog', catalog.url);
  }
  if (!params.has('from') && !params.has('catalog')) return null;
  if (options.palette && !isValidPaletteName(options.palette)) return null;
  if (options.palette) params.set('palette', options.palette);
  if (options.version && !isValidReleaseVersion(options.version)) return null;
  if (options.version) params.set('version', options.version);
  return `${platform.url}${INSTALL_ROUTE_PATH}?${params.toString()}`;
}

/** Builds a validated `https://<site>/workbench/palettes/new?catalog=...` redirect URL. */
export function buildWorkbenchInstallUrl(options: IBuildWorkbenchInstallUrlOptions): string | null {
  const site = validateInstallOriginUrl(options.siteOrigin, options);
  if (!site.ok) return null;
  const catalog = normalizeCatalogBaseUrl(options.catalog, options);
  if (!catalog.ok) return null;
  const params = new URLSearchParams({ catalog: catalog.url });
  if (options.palette && !isValidPaletteName(options.palette)) return null;
  if (options.palette) params.set('palette', options.palette);
  if (options.version && !isValidReleaseVersion(options.version)) return null;
  if (options.version) params.set('version', options.version);
  return `${site.url}${WORKBENCH_PALETTES_NEW_PATH}?${params.toString()}`;
}
