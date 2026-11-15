// WHAT PEOPLE MAY DO ON A SITE — the permissions the platform's hosts and the editor decide by, and
// the roles every site has from the start. A permission is a dotted name; a role is a named set of
// them, which may include other roles (@mosetta/server-action/access). A site's people are given
// roles — everywhere on the site, or within a part of it — and a site may define roles of its own
// beside these. A palette's own permissions are its own to name, under its own first word.
import type { IRole } from '@mosetta/server-action/access';

export { PermissionCatalogue, PermissionCatalogueError, SITE_PERMISSIONS } from './permissionCatalogue';
export type { IPermissionDefinition, IPalettePermissions } from './permissionCatalogue';

/** a permission as people are shown it: its name, and what it lets them do */
export interface IPermission {
  readonly name: string;
  readonly title: string;
  readonly about: string;
}

/** the permissions of a site, as the platform and the editor know them */
export const PERMISSIONS: readonly IPermission[] = [
  { name: 'content.edit', title: 'Edit content', about: 'Read and change the site\'s pages, prefabs and addresses as drafts; its media, its notes and what it links' },
  { name: 'content.publish', title: 'Publish', about: 'Publish, take down and delete the site\'s pages, prefabs and addresses' },
  { name: 'code.edit', title: 'Change the site\'s blocks', about: 'Read and change the sources of the site\'s own blocks, check them and build drafts of them' },
  { name: 'code.release', title: 'Release the site\'s blocks', about: 'Release the site\'s own blocks: every page that places them takes the new ones' },
  { name: 'assistant.use', title: 'Work with assistants', about: 'Give the site\'s assistants tasks — an assistant works as the person who asked, within what they may do' },
  { name: 'services.manage', title: 'Manage services', about: 'Connect and end the services the site takes; stop and resume serving its own to other sites' },
  { name: 'secrets.manage', title: 'Manage secrets', about: 'Set and remove the keys and settings the site\'s server code asks for' },
  { name: 'palettes.manage', title: 'Manage palettes', about: 'Switch the platform\'s palettes of blocks on and off for the site' },
  { name: 'members.manage', title: 'Manage people', about: 'Give people roles on the site and take them back; define the site\'s own roles' },
  { name: 'site.remove', title: 'Remove the site', about: 'Remove the site with its content and code' },
];

/** who holds everything on a site — the one who made it, and whoever they share that with */
export const OWNER_ROLE = 'owner';
/** who works on a site's content and code, and manages nothing of the site itself */
export const EDITOR_ROLE = 'editor';

/** the roles every site has; a site's own are defined beside them and may include them */
export const BUILT_IN_ROLES: readonly IRole[] = [
  { name: OWNER_ROLE, permissions: ['*'] },
  { name: EDITOR_ROLE, permissions: ['content.*', 'code.*', 'assistant.*'] },
];

/** whether a role is one of those every site has — a site defines none of its own under these names */
export const isBuiltInRole = (name: string): boolean => BUILT_IN_ROLES.some((role) => role.name === name);

/** a site's roles: the built-in ones and its own (one of its own named like a built-in one is not read) */
export const rolesOfSite = (own: readonly IRole[]): IRole[] => [...BUILT_IN_ROLES, ...own.filter((role) => !isBuiltInRole(role.name))];
