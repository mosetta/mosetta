import { RedirectPolicy } from '@mosetta/core/internal';
import type { IDisabledExtension } from '@mosetta/core/internal';
import { isValidPackageName, parsePackageName, parseTileId } from '@mosetta/core/naming';
import type { IRoleDefinition, IRoleAssignment } from '@mosetta/server-action/access';

// The platform's tenancy model: people, projects, who may do what where. Records are plain data
// — what every adapter stores and returns, whatever it stores it in.

/**
 * A person, as the platform knows them: the id it gave them. Everything about a person — what they
 * are a member of, their tokens, their limit — is kept and compared by it, never by a login.
 */
export interface IUserRef {
  readonly id: string;
}

/** how a person is called: the sign-in they last came by (`github`) and their login there — words to show, never compared */
export interface IPersonName {
  readonly via: string;
  readonly login: string;
}

/** a person and how they are called */
export interface IPerson extends IUserRef, IPersonName {}

/**
 * A verified external identity: the exact issuer/subject pair, and words for display. Issuer
 * strings and subjects are case sensitive; neither a name nor email establishes an identity.
 */
export interface IIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly login: string;
}

export interface IUserRecord extends IPerson {
  /** how many projects this person may own — null: nobody set it, a newcomer's limit is theirs */
  readonly projectLimit: number | null;
  readonly createdAt: string;
}

/**
 * - provisioning: the record exists, its content is being seeded — not served yet
 * - active: served
 * - suspended: kept, not served (abuse, unpaid, the owner's request)
 * - deleting: physical cleanup is pending
 * - deleted: cleanup succeeded; the project and its retirement receipt reserve the address
 */
import type { IExternalTileHostRecord } from './externalTileHosts';
import type { IProjectMcpOverride } from './mcpOverrides';
import type { IPaletteCapabilityPolicy } from './paletteCapabilities';

export type TProjectStatus = 'provisioning' | 'active' | 'suspended' | 'deleting' | 'deleted';
export const PROJECT_STATUSES: readonly TProjectStatus[] = ['provisioning', 'active', 'suspended', 'deleting', 'deleted'];

/**
 * - shared: served by the platform's common worker, found by its host
 * - dedicated: a worker of its own, configured from that worker's env (the first projects)
 */
export type TProjectMode = 'shared' | 'dedicated';

/** where a project's content lives: a bucket (null — the platform's shared one) and a folder in it */
export interface IProjectStorage {
  readonly bucket: string | null;
  /** '' or a folder ending with '/' */
  readonly prefix: string;
}

export interface IProjectRecord {
  /** Authoritative retained logical removal; independent of cleanup progress. */
  readonly retired?: boolean;
  readonly id: string;
  /** the author name of the project's own prefabs (and modules): given from the subdomain at
   *  creation and immutable for the lifetime of the project */
  readonly namespace: string;
  /** `<subdomain>.<platform domain>` — unique, immutable for the lifetime of the project */
  readonly subdomain: string;
  readonly status: TProjectStatus;
  /** SQL always supplies this flag; false holds a new project outside ordinary serving. */
  readonly ready?: boolean;
  readonly mode: TProjectMode;
  readonly storage: IProjectStorage;
  readonly createdAt: string;
  /** where the pages are published when not at the project's own site (a client's domain
   *  proxying them) — canonical addresses and the sitemap name it; absent: the site itself */
  readonly publicOrigin?: string | null;
  /** the distributions the project has disconnected, by namespace — none: every one is connected */
  readonly disabledDistributions?: readonly string[];
  /** legacy palette releases (`pkg@ver`) emergency-retired from ServerAction calls; sorted, unique */
  readonly retiredPaletteVersions?: readonly string[];
  /** external HTTPS origins and `https://*.domain` wildcards permitted for SSR/SPA redirects; sorted, unique */
  readonly allowedRedirectOrigins?: readonly string[];
  /**
   * The tile palettes the project's site takes tiles from besides the platform's, by brand, in the
   * order attached. Read with the project by `bySubdomain` and `byId`; absent elsewhere.
   */
  readonly palettes?: readonly string[];
  /**
   * Those of `palettes` taken as a SERVICE: their blocks render here, their server runs at
   * their publisher — the site takes their public code only. Read with `palettes`.
   */
  readonly servedPalettes?: readonly string[];
  /**
   * Owning project subdomain for each attached palette brand (`brand -> ownerSubdomain`), so code
   * stores resolve to `projects/{ownerSubdomain}/`. Read with `palettes`.
   */
  readonly paletteOwners?: Readonly<Record<string, string>>;
  /** External public HTTPS tile hosts attached to this project (`transport: 'web'`). */
  readonly externalTileHosts?: readonly IExternalTileHostRecord[];
  /** Source-qualified grants read in the project snapshot used for action admission. */
  readonly paletteCapabilities?: readonly IPaletteCapabilityPolicy[];
  /** Explicitly disabled UI slots or data extension points for connected palettes (default: enabled). */
  readonly disabledExtensions?: readonly IDisabledExtension[];
  /** Per-palette and per-action MCP exposure overrides loaded inside the project snapshot. */
  readonly mcpOverrides?: readonly IProjectMcpOverride[];
}

/**
 * A TILE PALETTE: a released set of tiles of one package name stored inside its owning project's
 * code store (`projects/{ownerSubdomain}/`).
 */
export interface IPaletteRecord {
  /** stable unique identifier (`pal_...`) shared between the platform and palette publish config */
  readonly id: string;
  readonly brand: string;
  /** the project whose members publish into it */
  readonly projectId: string;
  readonly createdAt: string;
}

/** a palette GUID stored in palette publish config and `tile_palettes.id` */
export const PALETTE_ID_RE = /^[a-z0-9][a-z0-9_-]{7,63}$/i;

/** generates a fresh palette GUID (`pal_<uuid>`) */
export const paletteIdOf = (unique: string = crypto.randomUUID()): string => `pal_${unique.replace(/-/g, '')}`;

/** the disconnected namespaces as they are kept: well-formed, each once, in order; null — not a list */
export function asDisabledDistributions(namespaces: readonly unknown[]): string[] | null {
  if (!namespaces.every((n): n is string => typeof n === 'string' && isValidPackageName(n))) return null;
  return [...new Set(namespaces as string[])].sort();
}

/** parses one `pkg@ver` retired palette release identifier; null when malformed or `live` */
export function parseRetiredPaletteVersion(entry: unknown): { readonly pkg: string; readonly version: string } | null {
  if (typeof entry !== 'string') return null;
  const trimmed = entry.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return null;
  const pkg = trimmed.slice(0, at);
  const version = trimmed.slice(at + 1);
  if (!isValidPackageName(pkg) || version === 'live') return null;
  return parseTileId(`${pkg}@${version}/_/server`) ? { pkg, version } : null;
}

/** normalized sorted list of unique `pkg@ver` retired palette versions; null when any entry is invalid */
export function asRetiredPaletteVersions(entries: readonly unknown[]): string[] | null {
  const normalized: string[] = [];
  for (const entry of entries) {
    const parsed = parseRetiredPaletteVersion(entry);
    if (!parsed) return null;
    normalized.push(`${parsed.pkg}@${parsed.version}`);
  }
  return [...new Set(normalized)].sort();
}

/** normalized sorted list of unique external HTTPS redirect origin rules; null when any entry is invalid */
export function asAllowedRedirectOrigins(entries: readonly unknown[]): string[] | null {
  return RedirectPolicy.normalizeAllowedOrigins(entries);
}

/** the role that holds everything on a project: whoever made it, and whoever they share that with — a project always has one */
export const OWNER = 'owner';

/** A role contains operation/scope pairs and references stable role IDs in its project. */
export interface IProjectRole extends IRoleDefinition {}

/** An assignment always grants the whole role. */
export interface IRoleGrant extends IRoleAssignment {}

/** one role a person holds on a project — a person who holds several is there once for each */
export interface IMember extends IRoleGrant {
  readonly user: IPerson;
}

/** a project a person is a member of, and the roles they hold there */
export interface IMembership {
  readonly project: IProjectRecord;
  readonly grants: readonly IRoleGrant[];
}

/** whether a membership holds the role for the whole site */
export const holdsRole = (grants: readonly IRoleGrant[], role: string): boolean => grants.some((grant) => grant.roleId === role);

/** a provider's name and a login there as they are kept and compared: case folded (GitHub's logins are case-insensitive) */
export const folded = (text: string): string => text.trim().toLowerCase();

/** a new person's id */
export const userIdOf = (unique: string): string => `u_${unique.replace(/-/g, '')}`;

/** a project limit as kept: a whole number, never below none; anything else — none */
export function limitOf(limit: number | undefined): number {
  return typeof limit === 'number' && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
}

/**
 * The platform's OWN project, by its address: the one whose site is the cabinet. Its owners are the
 * platform's own people — what only the platform's people may do (publishing its own code) is theirs.
 */
export const PLATFORM_PROJECT = 'platform';

/**
 * Addresses the platform keeps for itself: its own services, and names a visitor would trust as
 * the platform's. A project may not take them.
 */
export const RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  'www', 'api', 'app', 'apps', 'auth', 'idp', 'login', 'signin', 'account', 'accounts', 'admin', 'administrator',
  'root', 'cdn', 'code', 'static', 'assets', 'media', 'files', 'mail', 'email', 'smtp', 'imap', 'ftp', 'ns', 'ns1', 'ns2',
  'dns', 'cabinet', 'console', 'dashboard', 'platform', 'mosetta', 'distro', 'distrojs', 'map', 'status', 'help',
  'support', 'docs', 'blog', 'dev', 'staging', 'test', 'preview', 'workbench', 'billing', 'pay', 'payments',
  'security', 'abuse', 'official', 'template', 'assistant', 'landing', 'ide', 'host',
]);

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;

/** why a subdomain cannot be a project's address, or null when it can */
export function subdomainIssue(subdomain: string): string | null {
  if (!SUBDOMAIN_RE.test(subdomain)) {
    return '3–32 characters: lowercase letters, digits and hyphens, not starting or ending with a hyphen';
  }
  if (subdomain.includes('--')) return 'no double hyphens';
  if (RESERVED_SUBDOMAINS.has(subdomain) || subdomain.startsWith('mosetta')) return 'reserved by the platform';
  return null;
}

/** why a brand cannot be registered as a new tile palette, or null when it can */
export function paletteBrandIssue(brand: string, options?: { readonly allowPlatformReserved?: boolean }): string | null {
  const parsed = parsePackageName(brand);
  if (!parsed) return 'lowercase npm package name (optional @scope/name)';
  if (brand.includes('--')) return 'no double hyphens';
  if (!options?.allowPlatformReserved) {
    if (parsed.scope === '@mosetta' || brand.startsWith('mosetta')) return 'reserved by the platform';
    if (!parsed.scope && RESERVED_SUBDOMAINS.has(parsed.name)) return 'reserved by the platform';
  }
  return null;
}

/** whether `brand` is a valid package name reserved for platform-operated system palettes (`@mosetta/*`, `mosetta*`, or reserved subdomain) */
export function isPlatformReservedPaletteBrand(brand: string): boolean {
  return paletteBrandIssue(brand) !== null && paletteBrandIssue(brand, { allowPlatformReserved: true }) === null;
}

/** an https origin (`https://www.acme.com`) — what a public origin must be — or null */
export function asPublicOrigin(value: string): string | null {
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(value.trim()) ? value.trim().toLowerCase() : null;
}

/** the folder a shared-bucket project's content lives in — scoped by immutable project id */
export const projectPrefix = (id: string): string => `projects/${id}/`;
