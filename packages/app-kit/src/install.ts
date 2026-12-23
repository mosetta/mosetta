/**
 * @doc Install Deep-link
 *
 * Pure validator, parser, URL builder, and read-only catalog discovery for Mosetta universal
 * palette install links (`https://platform.<domain>/install?from=...` ->
 * `https://<site>/workbench/palettes/new?catalog=...`).
 *
 * @topic Security invariants
 *
 * - Accepts only `https://` origins (or explicit `http://localhost` / `http://127.0.0.1` when
 *   `allowLocalhost: true` is passed in local development).
 * - Rejects relative paths, protocol-relative URLs, embedded credentials, non-HTTP schemes,
 *   and private/internal network hosts to prevent open-redirect and SSRF vulnerabilities.
 * - Discovery is strictly read-only (`GET /.well-known/mosetta-catalog.json`, optional header
 *   probe, and `GET index.json`) and never installs a palette automatically.
 *
 * @example
 * ```ts
 * import { buildPlatformInstallUrl, parseInstallDeepLink } from '@mosetta/app-kit/install';
 *
 * const cta = buildPlatformInstallUrl({
 *   platformOrigin: 'https://platform.mosetta.dev',
 *   from: 'https://experiments.mosetta.dev',
 * });
 * const parsed = parseInstallDeepLink('?from=https://experiments.mosetta.dev');
 * ```
 */
import {
  buildPlatformInstallUrl,
  buildWorkbenchInstallUrl,
  deriveProjectCatalogUrl,
  INSTALL_ROUTE_PATH,
  isLocalhostHost,
  isValidPaletteName,
  isValidReleaseVersion,
  normalizeCatalogBaseUrl,
  parseInstallDeepLink,
  validateInstallOriginUrl,
  WELL_KNOWN_CATALOG_PATH,
  WORKBENCH_PALETTES_NEW_PATH,
} from './install/installDeepLink';

/** Grouped Install Deep-link constants, validation, parsing, and URL builders. */
export const InstallDeepLink = {
  WELL_KNOWN_PATH: WELL_KNOWN_CATALOG_PATH,
  INSTALL_PATH: INSTALL_ROUTE_PATH,
  WORKBENCH_NEW_PATH: WORKBENCH_PALETTES_NEW_PATH,
  isLocalhostHost,
  isValidPaletteName,
  isValidReleaseVersion,
  validateOriginUrl: validateInstallOriginUrl,
  normalizeCatalogUrl: normalizeCatalogBaseUrl,
  parse: parseInstallDeepLink,
  deriveProjectCatalogUrl,
  buildPlatformUrl: buildPlatformInstallUrl,
  buildWorkbenchUrl: buildWorkbenchInstallUrl,
} as const;

export {
  buildPlatformInstallUrl,
  buildWorkbenchInstallUrl,
  deriveProjectCatalogUrl,
  INSTALL_ROUTE_PATH,
  isLocalhostHost,
  isValidPaletteName,
  isValidReleaseVersion,
  normalizeCatalogBaseUrl,
  parseInstallDeepLink,
  validateInstallOriginUrl,
  WELL_KNOWN_CATALOG_PATH,
  WORKBENCH_PALETTES_NEW_PATH,
};
export type {
  IBuildPlatformInstallUrlOptions,
  IBuildWorkbenchInstallUrlOptions,
  IInstallDeepLinkOptions,
  IParsedInstallLink,
  TInstallLinkErrorCode,
  TInstallLinkParseResult,
  TInstallUrlResult,
} from './install/installDeepLink';
export { discoverCatalogFromProject } from './install/discoverCatalog';
export type {
  IDiscoverCatalogOptions,
  IDiscoveredCatalog,
  IDiscoveredPaletteSummary,
  TDiscoverCatalogResult,
} from './install/discoverCatalog';
