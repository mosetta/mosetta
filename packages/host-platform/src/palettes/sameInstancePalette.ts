import type { IExternalTileHostRecord } from '@mosetta/tenancy';
import type { IExternalCatalogRelease } from './externalCatalog';
import { isTrustedSystemPaletteSource } from './systemPaletteOwners';
import type { TTrustedServiceSources } from './systemPaletteOwners';

/** Synthetic host id prefix returned by the palette connect door for same-instance trusted attachments. */
export const SAME_INSTANCE_HOST_PREFIX = 'same-instance:';

const OWNER_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESTRICTED_SAME_INSTANCE_OWNERS = new Set(['platform', 'editor']);

/** Extracts the `https://<code-host>/projects/` prefix from the installation's public code base URL. */
export function sameInstanceProjectsOriginOf(codeBase: string): string | null {
  if (!codeBase.startsWith('https://')) return null;
  const parsed = new URL(codeBase.endsWith('/') ? codeBase : `${codeBase}/`);
  if (!parsed.pathname.startsWith('/projects/')) return null;
  return new URL('/projects/', parsed).href;
}

/**
 * Resolves the canonical owner subdomain when `catalogUrl` points to a trusted first-party palette
 * hosted on the same Mosetta installation (`https://code.<domain>/projects/<owner>/`).
 * Returns `null` for third-party HTTPS catalogs, untrusted owners, or reserved `platform`/`editor` owners.
 */
export function resolveSameInstancePaletteOwner(input: {
  readonly codeBase: string;
  readonly catalogUrl: string;
  readonly palette: string;
  readonly trustedSources?: TTrustedServiceSources;
}): string | null {
  const projectsOrigin = sameInstanceProjectsOriginOf(input.codeBase);
  if (!projectsOrigin || !input.catalogUrl.startsWith(projectsOrigin)) return null;
  const rest = input.catalogUrl.slice(projectsOrigin.length);
  const match = /^([^/]+)\/$/.exec(rest);
  if (!match) return null;
  const owner = match[1];
  if (!OWNER_SUBDOMAIN_RE.test(owner) || RESTRICTED_SAME_INSTANCE_OWNERS.has(owner)) return null;
  return isTrustedSystemPaletteSource(owner, input.palette, input.trustedSources) ? owner : null;
}

/** Builds the synthetic host id used by Workbench consent screens for a same-instance attachment. */
export function sameInstanceHostIdOf(owner: string): string {
  return `${SAME_INSTANCE_HOST_PREFIX}${owner}`;
}

/** Extracts the canonical owner subdomain from a synthetic same-instance host id, or `null` otherwise. */
export function parseSameInstanceHostId(id: string): string | null {
  if (!id.startsWith(SAME_INSTANCE_HOST_PREFIX)) return null;
  const owner = id.slice(SAME_INSTANCE_HOST_PREFIX.length);
  return OWNER_SUBDOMAIN_RE.test(owner) && !RESTRICTED_SAME_INSTANCE_OWNERS.has(owner) ? owner : null;
}

/**
 * Unwraps `ext/same-instance:<owner>` capability source queries produced by older Workbench clients
 * into the canonical same-instance source `<owner>`. Leaves real external (`ext/<uuid>`) sources intact.
 */
export function resolveSameInstanceCapabilitySource(source: string | undefined): string | undefined {
  if (!source || !source.startsWith(`ext/${SAME_INSTANCE_HOST_PREFIX}`)) return source;
  return parseSameInstanceHostId(source.slice('ext/'.length)) ?? source;
}

/** Builds a synthetic host record representing a newly connected or approved same-instance palette. */
export function sameInstanceHostRecordOf(input: {
  readonly projectId: string;
  readonly owner: string;
  readonly url: string;
  readonly label: string | null;
  readonly allowServerActions: boolean;
  readonly pin?: IExternalCatalogRelease['pin'];
}): IExternalTileHostRecord {
  return {
    id: sameInstanceHostIdOf(input.owner),
    projectId: input.projectId,
    url: input.url,
    label: input.label,
    allowServerActions: input.allowServerActions,
    enabled: true,
    createdAt: new Date().toISOString(),
    ...(input.pin ? { pin: input.pin } : {}),
  };
}
