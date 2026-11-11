// The platform's tenancy model: people, projects, who may do what where. Records are plain data
// — what every adapter stores and returns, whatever it stores it in.

/** a person, as a sign-in names them: the identity provider and the login there */
export interface IUserRef {
  /** the identity provider (`github`) */
  readonly via: string;
  /** the login at that provider — compared case-insensitively (GitHub logins are) */
  readonly login: string;
}

export interface IUserRecord extends IUserRef {
  /** how many projects this person may own; new people get 0, the platform raises it */
  readonly projectLimit: number;
  readonly createdAt: string;
}

/**
 * - provisioning: the record exists, its content is being seeded — not served yet
 * - active: served
 * - suspended: kept, not served (abuse, unpaid, the owner's request)
 * - deleting: its content is being removed; the record goes last
 */
export type TProjectStatus = 'provisioning' | 'active' | 'suspended' | 'deleting';
export const PROJECT_STATUSES: readonly TProjectStatus[] = ['provisioning', 'active', 'suspended', 'deleting'];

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
  readonly id: string;
  /** the author name of the project's own prefabs (and modules): given from the subdomain at
   *  creation, kept through a rename */
  readonly namespace: string;
  /** `<subdomain>.<platform domain>` — unique, the project's address */
  readonly subdomain: string;
  readonly status: TProjectStatus;
  readonly mode: TProjectMode;
  readonly storage: IProjectStorage;
  readonly createdAt: string;
  /** where the pages are published when not at the project's own site (a client's domain
   *  proxying them) — canonical addresses and the sitemap name it; absent: the site itself */
  readonly publicOrigin?: string | null;
  /** the distributions the project has disconnected, by namespace — none: every one is connected */
  readonly disabledDistributions?: readonly string[];
  /** the address of its icon (a picture in its media) — its face, and every page's icon; absent: none chosen */
  readonly icon?: string | null;
  /**
   * The tile palettes the project's site takes tiles from besides the platform's, by brand, in the
   * order attached. Read with the project by `bySubdomain` and `byId`; absent elsewhere.
   */
  readonly palettes?: readonly string[];
  /**
   * Those of `palettes` taken as a SERVICE (ADR-0090): their blocks render here, their server runs at
   * their publisher — the site takes their public code only. Read with `palettes`.
   */
  readonly servedPalettes?: readonly string[];
}

/**
 * A TILE PALETTE: a released set of tiles of one brand, a tile host of its own (the folder
 * `palettes/<brand>/` of the platform's code stores).
 */
export interface IPaletteRecord {
  readonly brand: string;
  /** the project whose members publish into it */
  readonly projectId: string;
  readonly createdAt: string;
}

/** a distribution namespace as the catalog names it */
const NAMESPACE_RE = /^[a-z][a-z0-9-]{0,62}$/;

/** the disconnected namespaces as they are kept: well-formed, each once, in order; null — not a list */
export function asDisabledDistributions(namespaces: readonly unknown[]): string[] | null {
  if (!namespaces.every((n): n is string => typeof n === 'string' && NAMESPACE_RE.test(n))) return null;
  return [...new Set(namespaces as string[])].sort();
}

export type TRole = 'owner' | 'editor';
export const ROLES: readonly TRole[] = ['owner', 'editor'];

export interface IMember {
  readonly user: IUserRef;
  readonly role: TRole;
}

export interface IMembership {
  readonly project: IProjectRecord;
  readonly role: TRole;
}

/** the key a person is compared by — the provider and the login, case folded */
export function userKey(user: IUserRef): string {
  return `${user.via.toLowerCase()}:${user.login.toLowerCase()}`;
}

export function normalizeUser(user: IUserRef): IUserRef {
  return { via: user.via.toLowerCase(), login: user.login.toLowerCase() };
}

/** a project limit as kept: a whole number, never below none; anything else — none */
export function limitOf(limit: number | undefined): number {
  return typeof limit === 'number' && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
}

/**
 * Addresses the platform keeps for itself: its own services, and names a visitor would trust as
 * the platform's. A project may not take them.
 */
export const RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  'www', 'api', 'app', 'apps', 'auth', 'login', 'signin', 'account', 'accounts', 'admin', 'administrator',
  'root', 'cdn', 'static', 'assets', 'media', 'files', 'mail', 'email', 'smtp', 'imap', 'ftp', 'ns', 'ns1', 'ns2',
  'dns', 'cabinet', 'console', 'dashboard', 'platform', 'mosetta', 'distro', 'distrojs', 'map', 'status', 'help',
  'support', 'docs', 'blog', 'dev', 'staging', 'test', 'preview', 'workbench', 'billing', 'pay', 'payments',
  'security', 'abuse', 'official', 'template', 'assistant',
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

/** an https origin (`https://www.acme.com`) — what a public origin must be — or null */
export function asPublicOrigin(value: string): string | null {
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(value.trim()) ? value.trim().toLowerCase() : null;
}

/** an icon's address: an https address of a picture, at most 2048 characters, no credentials in it */
export function asIconAddress(value: string): string | null {
  const raw = value.trim();
  if (raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

/** the folder a shared-bucket project's content lives in — by id, so a rename moves nothing */
export const projectPrefix = (id: string): string => `projects/${id}/`;
