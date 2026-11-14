// THE SITE'S PEOPLE AND ROLES, as the host's door says them (`members` among its capabilities) —
// the words the People card on Home shows and sends. A person holds roles, each for the whole site
// or for a part of it; a role is a named set of permissions and may include other roles.

/** a role a person holds: for the whole site, or for a part of it */
export interface IHeldRole {
  readonly role: string;
  readonly where?: string;
}

export interface ISitePerson {
  readonly id: string;
  readonly via: string;
  readonly login: string;
  readonly grants: readonly IHeldRole[];
}

export interface ISiteRole {
  readonly name: string;
  readonly permissions: readonly string[];
  readonly includes: readonly string[];
  /** one of the roles every site has — a site defines its own beside them */
  readonly builtIn: boolean;
}

export interface IPermissionShown {
  readonly name: string;
  readonly title: string;
  readonly about: string;
}

/** the list, as the door answers it */
export interface ISitePeople {
  readonly people: readonly ISitePerson[];
  readonly roles: readonly ISiteRole[];
  readonly permissions: readonly IPermissionShown[];
  /** the person asking may change the list */
  readonly manage: boolean;
}

/** what the door is asked to do */
export type TPeopleChange
  = | { readonly do: 'grant'; readonly person: { readonly id: string } | { readonly via: string; readonly login: string }; readonly role: string; readonly where?: string }
  | { readonly do: 'revoke'; readonly person: { readonly id: string }; readonly role: string; readonly where?: string }
  | { readonly do: 'remove'; readonly person: { readonly id: string } }
  | { readonly do: 'role'; readonly role: { readonly name: string; readonly permissions: readonly string[]; readonly includes: readonly string[] } }
  | { readonly do: 'unrole'; readonly name: string };

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === 'string');

const personOf = (value: unknown): ISitePerson | null => (isObject(value) && typeof value.id === 'string' && typeof value.login === 'string' && Array.isArray(value.grants)
  ? {
    id: value.id,
    via: typeof value.via === 'string' ? value.via : '',
    login: value.login,
    grants: value.grants.flatMap((held: unknown) => (isObject(held) && typeof held.role === 'string' ? [typeof held.where === 'string' ? { role: held.role, where: held.where } : { role: held.role }] : [])),
  }
  : null);

const roleOf = (value: unknown): ISiteRole | null => (isObject(value) && typeof value.name === 'string' && isNames(value.permissions) && isNames(value.includes)
  ? { name: value.name, permissions: value.permissions, includes: value.includes, builtIn: value.builtIn === true }
  : null);

const permissionOf = (value: unknown): IPermissionShown | null => (isObject(value) && typeof value.name === 'string' && typeof value.title === 'string'
  ? { name: value.name, title: value.title, about: typeof value.about === 'string' ? value.about : '' }
  : null);

/** the door's answer as the list — null: not one (a refusal, another host's words) */
export function sitePeopleOf(body: unknown): ISitePeople | null {
  if (!isObject(body) || !Array.isArray(body.people) || !Array.isArray(body.roles)) return null;
  return {
    people: body.people.flatMap((one: unknown) => personOf(one) ?? []),
    roles: body.roles.flatMap((one: unknown) => roleOf(one) ?? []),
    permissions: Array.isArray(body.permissions) ? body.permissions.flatMap((one: unknown) => permissionOf(one) ?? []) : [],
    manage: body.manage === true,
  };
}

/** a role held, in a few words: `editor`, or `editor · pages/blog/*` for a part of the site */
export const heldRoleLabel = (held: IHeldRole): string => (held.where ? `${held.role} · ${held.where}` : held.role);

/** what a role holds, in a line: the roles it includes, then its own permissions */
export function roleSummary(role: ISiteRole): string {
  const parts = [...role.includes.map((name) => `all of ${name}`), ...role.permissions.map((permission) => (permission === '*' ? 'everything' : permission))];
  return parts.length ? parts.join(', ') : 'nothing yet';
}

/** a part of a site as typed: nothing (or `*`) — the whole site; else the path, without the slashes around it */
export function placeTyped(text: string): string | undefined {
  const typed = text.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return !typed || typed === '*' ? undefined : typed;
}

/** the grant a form asks for: somebody new by their login at the sign-in the asker came by, a role, a part of the site */
export function grantOf(login: string, via: string, role: string, where: string): TPeopleChange | null {
  const name = login.trim().replace(/^@/, '');
  if (!name || !role) return null;
  const place = placeTyped(where);
  return { do: 'grant', person: { via, login: name }, role, ...(place ? { where: place } : {}) };
}
