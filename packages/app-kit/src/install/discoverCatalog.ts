/**
 * Read-only project catalog discovery for Install Deep-links.
 * Resolves `/.well-known/mosetta-catalog.json`, `X-Mosetta-Catalog` headers, or Mosetta project
 * code store URLs, then reads `index.json` without triggering any side effects.
 */
import {
  deriveProjectCatalogUrl,
  isValidPaletteName,
  isValidReleaseVersion,
  normalizeCatalogBaseUrl,
  WELL_KNOWN_CATALOG_PATH,
} from './installDeepLink';
import type { IInstallDeepLinkOptions, IParsedInstallLink } from './installDeepLink';

export interface IDiscoveredPaletteSummary {
  readonly palette: string;
  readonly title: string;
  readonly description?: string;
  readonly latest: string;
  readonly versions: readonly string[];
  readonly iconUrl?: string;
}

export interface IDiscoveredCatalog {
  readonly catalogUrl: string;
  readonly from?: string;
  readonly selectedPalette?: string;
  readonly selectedVersion?: string;
  readonly palettes: readonly IDiscoveredPaletteSummary[];
  readonly discoveryMethod: 'explicit' | 'well-known' | 'header' | 'derived';
}

export type TDiscoverCatalogResult
  = | { readonly ok: true; readonly catalog: IDiscoveredCatalog }
    | { readonly ok: false; readonly code: 'INVALID_SOURCE' | 'UNREACHABLE' | 'INVALID_CATALOG'; readonly message: string };

export interface IDiscoverCatalogOptions extends IInstallDeepLinkOptions {
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

interface IWellKnownDocument {
  readonly catalogUrl: string;
  readonly palette?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseWellKnownDocument(raw: unknown, options: IInstallDeepLinkOptions): IWellKnownDocument | null {
  const doc = asRecord(raw);
  if (!doc || doc.version !== 1 || typeof doc.catalog !== 'string') return null;
  const normalized = normalizeCatalogBaseUrl(doc.catalog, options);
  if (!normalized.ok) return null;
  const rawPalette = typeof doc.palette === 'string' && isValidPaletteName(doc.palette) ? doc.palette : undefined;
  return { catalogUrl: normalized.url, ...(rawPalette ? { palette: rawPalette } : {}) };
}

function trimmedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parsePaletteSummary(
  palette: string,
  entryValue: unknown,
  catalogUrl: string,
): IDiscoveredPaletteSummary | null {
  const entry = asRecord(entryValue);
  if (!entry || !isValidPaletteName(palette)) return null;
  const latest = typeof entry.latest === 'string' && isValidReleaseVersion(entry.latest) ? entry.latest : '';
  const rawVersions = Array.isArray(entry.versions) ? entry.versions : [];
  const versions = [...new Set([
    ...(latest ? [latest] : []),
    ...rawVersions.filter((item): item is string => typeof item === 'string' && isValidReleaseVersion(item)),
  ])];
  const resolvedLatest = latest || versions[0];
  if (!resolvedLatest) return null;
  const rawIcon = trimmedText(entry.icon);
  const iconUrl = rawIcon && !rawIcon.includes('..')
    ? `${catalogUrl}${palette}@${resolvedLatest}/${rawIcon.replace(/^\/+/, '')}`
    : undefined;
  const description = trimmedText(entry.description);
  return {
    palette,
    title: trimmedText(entry.title) ?? palette,
    ...(description ? { description } : {}),
    latest: resolvedLatest,
    versions,
    ...(iconUrl ? { iconUrl } : {}),
  };
}

function parseIndexPalettes(raw: unknown, catalogUrl: string): IDiscoveredPaletteSummary[] | null {
  const doc = asRecord(raw);
  const rawPalettes = asRecord(doc?.palettes);
  if (!doc || doc.version !== 1 || !rawPalettes) return null;
  const out: IDiscoveredPaletteSummary[] = [];
  for (const [palette, entryValue] of Object.entries(rawPalettes)) {
    const summary = parsePaletteSummary(palette, entryValue, catalogUrl);
    if (summary) out.push(summary);
  }
  return out;
}

async function fetchJsonSafe(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly status: number }> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, status: res.status };
    }
    const data: unknown = await res.json();
    return { ok: true, data };
  } catch {
    // safe: network, CORS, or JSON parsing failures surface as unreachable discovery errors
    return { ok: false, status: 0 };
  }
}

async function probeHeaderCatalog(
  fromOrigin: string,
  options: IDiscoverCatalogOptions,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  try {
    const res = await fetchImpl(`${fromOrigin}/`, { method: 'HEAD', redirect: 'error', signal: options.signal });
    await res.body?.cancel();
    const header = res.headers.get('x-mosetta-catalog')?.trim();
    if (!header) return null;
    const normalized = normalizeCatalogBaseUrl(header, options);
    return normalized.ok ? normalized.url : null;
  } catch {
    // safe: header probe is an optional discovery fallback
    return null;
  }
}

async function resolveCatalogLocation(
  link: IParsedInstallLink,
  options: IDiscoverCatalogOptions,
  fetchImpl: typeof fetch,
): Promise<{ readonly catalogUrl: string; readonly method: IDiscoveredCatalog['discoveryMethod']; readonly discoveredPalette?: string } | null> {
  if (link.catalog) {
    return { catalogUrl: link.catalog, method: 'explicit' };
  }
  if (!link.from) return null;
  const wellKnown = await fetchJsonSafe(`${link.from}${WELL_KNOWN_CATALOG_PATH}`, fetchImpl, options.signal);
  if (wellKnown.ok) {
    const parsed = parseWellKnownDocument(wellKnown.data, options);
    if (parsed) return { catalogUrl: parsed.catalogUrl, method: 'well-known', discoveredPalette: parsed.palette };
  }
  const fromHeader = await probeHeaderCatalog(link.from, options, fetchImpl);
  if (fromHeader) return { catalogUrl: fromHeader, method: 'header' };
  const derived = deriveProjectCatalogUrl(link.from);
  return derived ? { catalogUrl: derived, method: 'derived' } : null;
}

function selectDiscoveredRelease(
  palettes: readonly IDiscoveredPaletteSummary[],
  link: IParsedInstallLink,
  discoveredPalette?: string,
): { readonly selectedPalette?: string; readonly selectedVersion?: string } {
  const preferred = link.palette ?? discoveredPalette;
  const matched = preferred
    ? palettes.find((item) => item.palette === preferred)
    : (palettes.length === 1 ? palettes[0] : undefined);
  const selectedPalette = matched?.palette ?? preferred;
  const selectedVersion = link.version ?? matched?.latest;
  return {
    ...(selectedPalette ? { selectedPalette } : {}),
    ...(selectedVersion ? { selectedVersion } : {}),
  };
}

/**
 * Discovers a Mosetta tile catalog and its published palettes from a validated install deep-link.
 * Strictly read-only: performs only GET/HEAD discovery and never mutates any project state.
 */
export async function discoverCatalogFromProject(
  link: IParsedInstallLink,
  options: IDiscoverCatalogOptions = {},
): Promise<TDiscoverCatalogResult> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const located = await resolveCatalogLocation(link, options, fetchImpl);
  if (!located) {
    return { ok: false, code: 'INVALID_SOURCE', message: 'Could not determine a catalog URL for this source' };
  }
  const indexRes = await fetchJsonSafe(`${located.catalogUrl}index.json`, fetchImpl, options.signal);
  if (!indexRes.ok) {
    const message = indexRes.status > 0 ? `Catalog index returned HTTP ${indexRes.status}` : 'Could not reach the palette catalog index';
    return { ok: false, code: 'UNREACHABLE', message };
  }
  const palettes = parseIndexPalettes(indexRes.data, located.catalogUrl);
  if (!palettes?.length) {
    return { ok: false, code: 'INVALID_CATALOG', message: 'The catalog contains no installable tile palettes' };
  }
  const selection = selectDiscoveredRelease(palettes, link, located.discoveredPalette);
  return {
    ok: true,
    catalog: {
      catalogUrl: located.catalogUrl,
      ...(link.from ? { from: link.from } : {}),
      ...selection,
      palettes,
      discoveryMethod: located.method,
    },
  };
}
