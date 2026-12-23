import { PRIMARY_TILE_HOST, tileHostOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IPaletteCapabilityPolicy } from '@mosetta/tenancy';
import { allowedPalettesOf } from './storeCatalogReader';

/**
 * Canonical project subdomains owning each first-party Mosetta tile palette.
 * Each palette publishes to its own `projects/<subdomain>/` code store instead of `projects/platform/`.
 */
export const SYSTEM_PALETTE_OWNERS: Readonly<Record<string, string>> = {
  '@mosetta/platform': 'platform',
  '@mosetta/editor': 'editor',
  '@mosetta/media-library': 'media',
  '@mosetta/experiments': 'experiments',
  '@mosetta/telemetry': 'telemetry',
  '@mosetta/forge': 'forge',
  '@mosetta/ui-kit-react': 'ui-kit',
  '@mosetta/blog-kit': 'blog-kit',
  '@mosetta/i18n-kit': 'i18n-kit',
  '@mosetta/assistant': 'assistant',
  '@mosetta/docs': 'docs',
  '@mosetta/landing': 'landing',
};

/** Reverse map from canonical project subdomain to its primary Mosetta palette package. */
export const SYSTEM_SITE_PALETTES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SYSTEM_PALETTE_OWNERS).map(([palette, site]) => [site, palette]),
);

/** Optional explicit operator override mapping a palette package name to additional trusted same-instance sources. */
export type TTrustedServiceSources = ReadonlyMap<string, ReadonlySet<string>>;

/** Canonical owner project subdomain for a first-party Mosetta palette, or undefined for non-system palettes. */
export function canonicalPaletteOwnerOf(palette: string): string | undefined {
  return Object.hasOwn(SYSTEM_PALETTE_OWNERS, palette) ? SYSTEM_PALETTE_OWNERS[palette] : undefined;
}

/** Primary Mosetta palette package owned by a canonical system site subdomain. */
export function paletteOfSystemSite(site: string): string | undefined {
  return Object.hasOwn(SYSTEM_SITE_PALETTES, site) ? SYSTEM_SITE_PALETTES[site] : undefined;
}

/**
 * True when `source` is a trusted same-instance source for `palette`:
 * its canonical owner project subdomain, the legacy `PRIMARY_TILE_HOST` during transition,
 * or an operator-configured `trustedServiceSources` entry. Never true for external (`ext/*`) sources.
 */
export function isTrustedSystemPaletteSource(
  source: string | undefined,
  palette: string,
  trustedSources?: TTrustedServiceSources,
): boolean {
  if (!source || source.startsWith('ext/')) return false;
  if (trustedSources?.get(palette)?.has(source)) return true;
  if (source === PRIMARY_TILE_HOST) return true;
  return canonicalPaletteOwnerOf(palette) === source;
}

/**
 * Returns the candidate trusted source keys for `palette` in priority order:
 * canonical owner project first, configured overrides next, and `PRIMARY_TILE_HOST` last.
 */
export function trustedPaletteSourceKeysOf(palette: string, trustedSources?: TTrustedServiceSources): readonly string[] {
  const keys = new Set<string>();
  const owner = canonicalPaletteOwnerOf(palette);
  if (owner) keys.add(owner);
  for (const extra of trustedSources?.get(palette) ?? []) {
    if (extra && !extra.startsWith('ext/')) keys.add(extra);
  }
  keys.add(PRIMARY_TILE_HOST);
  return [...keys];
}

/** Finds the active trusted capability policy row for `palette`, preferring its canonical owner source. */
export function findTrustedPalettePolicy(
  policies: readonly IPaletteCapabilityPolicy[] | undefined,
  palette: string,
  trustedSources?: TTrustedServiceSources,
): IPaletteCapabilityPolicy | undefined {
  if (!policies?.length) return undefined;
  for (const source of trustedPaletteSourceKeysOf(palette, trustedSources)) {
    const match = policies.find((row) => row.source === source && row.palette === palette);
    if (match) return match;
  }
  return undefined;
}

/** Resolves the best trusted provider source key serving `palette` on `side`, or null if absent. */
export function resolveTrustedPaletteSource(
  providers: readonly IStoreConnector[],
  palette: string,
  options: { readonly side?: 'public-code' | 'private-code'; readonly trustedSources?: TTrustedServiceSources } = {},
): string | null {
  const side = options.side ?? 'public-code';
  const available = new Set<string>();
  for (const provider of providers) {
    if (provider.store !== side) continue;
    const source = tileHostOf(provider);
    if (!isTrustedSystemPaletteSource(source, palette, options.trustedSources)) continue;
    const allowed = allowedPalettesOf(providers, source, side);
    if (allowed && !allowed.has(palette)) continue;
    available.add(source);
  }
  for (const preferred of trustedPaletteSourceKeysOf(palette, options.trustedSources)) {
    if (available.has(preferred)) return preferred;
  }
  return null;
}

/** Parses optional `TRUSTED_SERVICE_SOURCES` JSON (`{ "@mosetta/telemetry": ["telemetry"] }`). */
export function parseTrustedServiceSources(raw: string | undefined): TTrustedServiceSources | undefined {
  if (!raw?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // safe: ignore malformed optional override and fall back to canonical owners
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const map = new Map<string, ReadonlySet<string>>();
  for (const [palette, sources] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(sources)) continue;
    const valid = new Set(sources.filter((item): item is string => typeof item === 'string' && Boolean(item) && !item.startsWith('ext/')));
    if (valid.size > 0) map.set(palette, valid);
  }
  return map.size > 0 ? map : undefined;
}
