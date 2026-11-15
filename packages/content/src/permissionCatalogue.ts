import { AppError } from '@mosetta/core';
import { COMMON_SCOPE, OPERATION_RE } from '@mosetta/server-action/access';
import type { IOperationDefinition, IRoleDefinition } from '@mosetta/server-action/access';

/** a named operation exposed by the platform or an installed palette */
export interface IPermissionDefinition extends IOperationDefinition {
  readonly title: string;
  readonly about: string;
}

export interface IPalettePermissions {
  readonly brand: string;
  readonly permissions: readonly IPermissionDefinition[];
}

export class PermissionCatalogueError extends AppError {
  constructor(name: string, reason: string) {
    super({ appErrorType: 'PERMISSION_CATALOGUE', message: `${name}: ${reason}` });
  }
}

/** The operations known by every project; resource operations are evaluated in the resource's scope. */
export const SITE_PERMISSIONS: readonly IPermissionDefinition[] = [
  { name: 'content.read', target: 'resource', title: 'Read content', about: 'Read resources and drafts, browse their versions and open previews' },
  { name: 'content.edit', target: 'resource', title: 'Edit content', about: 'Create resources and change their drafts' },
  { name: 'content.publish', target: 'resource', title: 'Publish content', about: 'Publish resources or take them down' },
  { name: 'content.delete', target: 'resource', title: 'Delete content', about: 'Delete a resource, including its published version' },
  { name: 'resource.move', target: 'resource', title: 'Move resources', about: 'Move resources; required in both the source and destination scope' },
  { name: 'roles.assign', target: 'resource', title: 'Assign roles', about: 'Give and revoke roles within the permissions you hold' },
  { name: 'roles.manage', target: 'resource', title: 'Define roles', about: 'Create and change role definitions within the permissions you hold' },
  { name: 'scopes.manage', target: 'resource', title: 'Manage scopes', about: 'Rename, describe or remove an empty scope' },
  { name: 'scopes.create', target: 'project', title: 'Create scopes', about: 'Create resource scopes for this project' },
  { name: 'assistant.use', target: 'resource', title: 'Use assistants', about: 'Ask assistants to work within your permissions in this scope' },
  { name: 'code.edit', target: 'project', title: 'Edit code', about: 'Read, change and build the project\'s own tile sources' },
  { name: 'code.release', target: 'project', title: 'Release code', about: 'Release the project\'s own tiles, affecting every page that uses them' },
  { name: 'services.manage', target: 'project', title: 'Manage services', about: 'Connect, disconnect, stop and resume services' },
  { name: 'secrets.manage', target: 'project', title: 'Manage secrets', about: 'Set and remove secrets and server settings' },
  { name: 'palettes.manage', target: 'project', title: 'Manage palettes', about: 'Enable and disable the project\'s tile palettes' },
  { name: 'site.remove', target: 'project', title: 'Remove site', about: 'Remove the project with its content and code' },
];

/** A validated, collision-free catalogue combining platform operations and installed palettes. */
export class PermissionCatalogue {
  private readonly definitions = new Map<string, IPermissionDefinition>();

  constructor(palettes: readonly IPalettePermissions[] = []) {
    for (const permission of SITE_PERMISSIONS) this.add(permission);
    for (const palette of palettes) {
      if (!/^[a-z][a-z0-9-]{0,62}$/.test(palette.brand)) throw new PermissionCatalogueError(palette.brand, 'invalid palette brand');
      for (const permission of palette.permissions) {
        if (!permission.name.startsWith(`${palette.brand}.`)) {
          throw new PermissionCatalogueError(permission.name, `must belong to palette ${palette.brand}`);
        }
        this.add(permission);
      }
    }
  }

  private add(permission: IPermissionDefinition): void {
    if (!OPERATION_RE.test(permission.name) || !permission.title.trim() || !permission.about.trim()
      || !['resource', 'project'].includes(permission.target)) {
      throw new PermissionCatalogueError(permission.name, 'requires a dotted name, title, description and resource/project target');
    }
    if (this.definitions.has(permission.name)) throw new PermissionCatalogueError(permission.name, 'operation is already declared');
    this.definitions.set(permission.name, { ...permission });
  }

  entries(): IPermissionDefinition[] {
    return [...this.definitions.values()].map((permission) => ({ ...permission }));
  }

  get(name: string): IPermissionDefinition | null {
    const permission = this.definitions.get(name);
    return permission ? { ...permission } : null;
  }

  /** Fresh role records: changing a caller's copy never changes another project's defaults. */
  initialRoles(projectId: string): IRoleDefinition[] {
    return [
      { projectId, id: 'owner', title: 'Owner', allowances: [{ permission: '*', scopeId: '*' }], includes: [] },
      {
        projectId,
        id: 'editor',
        title: 'Editor',
        allowances: ['content.read', 'content.edit', 'content.publish', 'assistant.use']
          .map((permission) => ({ permission, scopeId: COMMON_SCOPE })),
        includes: [],
      },
    ];
  }
}
