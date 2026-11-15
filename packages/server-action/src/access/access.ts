/**
 * @topic What a caller may do
 *
 * An action's `authorize` decides by what the host vouches the caller MAY DO on this site — never by
 * who they are. The host says it as `may`: a list of allowances, each a permission — `content.publish`,
 * or a pattern of them: `content.*`, `*` — and, where it does not hold for the whole site, the part
 * it holds for: a path, or a pattern `pages/blog/*`. An action asks `can(caller, permission, place)`.
 *
 * The framework knows the shape — permissions are dotted names, places are paths — never what a
 * permission means: the names are the host's and the palettes' own. People are given ROLES, named
 * sets of permissions that may include other roles; a host opens a person's roles into allowances
 * (`allowancesFor`) before it vouches for them, so code never reads a role.
 */

export { AccessPolicy, RolePolicy, ProjectAllowances, ALL_SCOPES, COMMON_SCOPE, OPERATION_RE } from './policy';
export type { IPermissionScope, IProjectAllowance, IRoleDefinition, IRoleAssignment, IOperationDefinition, IRoleIssue, TRoleIssue, TAllowanceHolder } from './policy';

/** whoever a host said `may` about: a caller, or a person a call is made for — nobody, when there is none */
export type TMayHolder = { readonly may?: unknown } | null | undefined;

/** one thing the host vouches a caller may do on this site */
export interface IAllowance {
  /** a permission — `content.publish` — or a pattern of them: `content.*`, `*` */
  readonly permission: string;
  /** the part of the site it holds for: a path, or a pattern `pages/blog/*` — absent: all of it */
  readonly where?: string;
}

/** a permission as it is named: lowercase words joined by dots */
export const PERMISSION_RE = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
/** a permission, or a pattern of them: `content.*`, `*` */
export const PERMISSION_PATTERN_RE = /^(?:\*|[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*(?:\.\*)?)$/;
/** a part of a site: a path, or everything under one — `pages/blog/*` */
export const PLACE_PATTERN_RE = /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9_.~-]+(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9_.~-]+)*(?:\/\*)?$/;

/** whether a pattern of permissions names this one: itself, everything under its prefix (`content.*`), or anything (`*`) */
export const permissionMatches = (pattern: string, permission: string): boolean => pattern === '*'
  || pattern === permission
  || (pattern.endsWith('.*') && permission.startsWith(pattern.slice(0, -1)));

/** whether a part of a site holds this place: the whole site (no pattern), the path itself, or anything under it (`pages/blog/*`) */
export const placeMatches = (pattern: string | undefined, place: string): boolean => !pattern
  || pattern === place
  || (pattern.endsWith('/*') && (place === pattern.slice(0, -2) || place.startsWith(pattern.slice(0, -1))));

function allowanceOf(value: unknown): IAllowance | null {
  const raw = value as Partial<IAllowance> | null;
  if (!raw || typeof raw !== 'object' || typeof raw.permission !== 'string' || !PERMISSION_PATTERN_RE.test(raw.permission)) return null;
  if (raw.where === undefined) return { permission: raw.permission };
  return typeof raw.where === 'string' && PLACE_PATTERN_RE.test(raw.where) ? { permission: raw.permission, where: raw.where } : null;
}

/** what the host says the caller may do (`may`), as it is read: the well-formed allowances — none for nobody */
export function allowancesOf(caller: TMayHolder): IAllowance[] {
  const said: unknown = caller?.may;
  return Array.isArray(said) ? said.flatMap((one) => allowanceOf(one) ?? []) : [];
}

/**
 * Whether the caller may: `permission` on `place` when one is named (a page's path) — or, when none
 * is, anywhere on the site at all: what a screen asks before it offers a button; the action that
 * does the thing asks with the place.
 */
export function can(caller: TMayHolder, permission: string, place?: string): boolean {
  return allowancesOf(caller).some((held) => permissionMatches(held.permission, permission) && (place === undefined || placeMatches(held.where, place)));
}

/** a pattern of permissions holds another: anything; itself; everything under its first words — a narrower pattern too */
const patternCovers = (own: string, needed: string): boolean => own === '*'
  || own === needed
  || (own.endsWith('.*') && needed !== '*' && needed.startsWith(own.slice(0, -1)));

/** a part of a site holds another: the whole site holds any; a folder holds itself, what is under it, and a narrower folder */
const placeCovers = (own: string | undefined, needed: string | undefined): boolean => !own
  || (needed !== undefined && (own === needed || (own.endsWith('/*') && (needed === own.slice(0, -2) || needed.startsWith(own.slice(0, -1))))));

/**
 * Whether what somebody may do COVERS an allowance: every permission it names, everywhere it holds —
 * what is asked before one person gives another a role: nobody gives what they do not hold.
 */
export function covers(held: readonly IAllowance[], needed: IAllowance): boolean {
  return held.some((own) => patternCovers(own.permission, needed.permission) && placeCovers(own.where, needed.where));
}

/** whether the host vouches the caller may do anything here at all — a member of the site */
export const mayAnything = (caller: TMayHolder): boolean => allowancesOf(caller).length > 0;

// ---- roles: how people are given permissions -------------------------------------------------

/** a named set of permissions; it may include other roles, whose permissions are its own too */
export interface IRole {
  readonly name: string;
  /** permissions, or patterns of them */
  readonly permissions: readonly string[];
  /** the roles it includes, by name */
  readonly includes?: readonly string[];
}

/** a role given to a person: everywhere on the site, or within a part of it */
export interface IGrant {
  readonly role: string;
  /** the part of the site it is given for: a path, or a pattern `pages/blog/*` — absent: all of it */
  readonly where?: string;
}

/** a role as it is named: a lowercase word */
export const ROLE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** the permissions a role holds — its own and those of every role it includes, a ring of roles opened once; a role nobody defined holds none */
export function permissionsOf(role: string, roles: readonly IRole[]): string[] {
  const byName = new Map(roles.map((one) => [one.name, one]));
  const seen = new Set<string>();
  const held = new Set<string>();
  const open = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const found = byName.get(name);
    if (!found) return;
    for (const permission of found.permissions) if (PERMISSION_PATTERN_RE.test(permission)) held.add(permission);
    for (const included of found.includes ?? []) open(included);
  };
  open(role);
  return [...held];
}

/**
 * What a person's grants let them do: every role opened into its permissions, each within the part
 * of the site the grant was given for. What a host vouches for as `may`.
 */
export function allowancesFor(grants: readonly IGrant[], roles: readonly IRole[]): IAllowance[] {
  const out = new Map<string, IAllowance>();
  for (const grant of grants) {
    const where = grant.where && PLACE_PATTERN_RE.test(grant.where) ? grant.where : undefined;
    if (grant.where && !where) continue; // a place nobody can read is no place: the grant holds nothing
    for (const permission of permissionsOf(grant.role, roles)) {
      out.set(`${permission} @ ${where ?? ''}`, where ? { permission, where } : { permission });
    }
  }
  return [...out.values()];
}
