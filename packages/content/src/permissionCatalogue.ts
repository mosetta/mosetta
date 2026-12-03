import { AppError } from '@mosetta/core';
import { DISTRIBUTION_TILE_NAME, formatDistributionId, isValidPackageName, parseTileId } from '@mosetta/core/naming';
import { COMMON_SCOPE, OPERATION_RE } from '@mosetta/server-action/access';
import type { IOperationDefinition, IRoleDefinition } from '@mosetta/server-action/access';
import { compareVersions } from './versions';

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
      if (!isValidPackageName(palette.brand)) throw new PermissionCatalogueError(palette.brand, 'invalid palette brand');
      for (const permission of palette.permissions) {
        if (typeof permission.name !== 'string' || !permission.name.startsWith(`${palette.brand}.`)) {
          throw new PermissionCatalogueError(permission.name, `must belong to palette ${palette.brand}`);
        }
        this.add(permission);
      }
    }
  }

  private static parseDistributionEntry(descriptor: unknown): { readonly brand: string; readonly version: string; readonly permissions: unknown } | null {
    if (!descriptor || typeof descriptor !== 'object') return null;
    const raw = descriptor as { id?: unknown; reference?: { type?: unknown; namespace?: unknown; version?: unknown }; permissions?: unknown };
    if (raw.reference?.type !== 'distribution') return null;
    const { namespace: brand, version } = raw.reference;
    const validBrand = typeof brand === 'string' && isValidPackageName(brand);
    const validVersion = typeof version === 'string' && Boolean(version) && version.length <= 128;
    const parsedId = typeof raw.id === 'string' ? parseTileId(raw.id) : null;
    if (!validBrand || !validVersion || !parsedId
      || parsedId.tile !== DISTRIBUTION_TILE_NAME
      || parsedId.facet !== 'distribution'
      || raw.id !== formatDistributionId(brand, version)) {
      throw new PermissionCatalogueError('distribution', 'invalid identity in permission descriptor');
    }
    return { brand, version, permissions: raw.permissions };
  }

  private static validatePalettePermissions(brand: string, permissions: unknown): IPalettePermissions {
    if (permissions === undefined) return { brand, permissions: [] };
    if (!Array.isArray(permissions) || permissions.length > 200) {
      throw new PermissionCatalogueError(brand, 'requires at most 200 declared operations');
    }
    for (const permission of permissions as unknown[]) {
      if (!permission || typeof permission !== 'object' || Array.isArray(permission)
        || Object.keys(permission).some((key) => !['name', 'title', 'about', 'target'].includes(key))) {
        throw new PermissionCatalogueError(brand, 'invalid operation declaration');
      }
    }
    return { brand, permissions: permissions as IPermissionDefinition[] };
  }

  /** The newest released descriptor defines a palette's current operations, including removals. */
  static fromDescriptors(descriptors: readonly unknown[], disabled: readonly string[] = []): PermissionCatalogue {
    const newest = new Map<string, { version: string; permissions: unknown }>();
    for (const descriptor of descriptors) {
      const parsed = PermissionCatalogue.parseDistributionEntry(descriptor);
      if (!parsed || disabled.includes(parsed.brand)) continue;
      const held = newest.get(parsed.brand);
      if (!held || compareVersions(parsed.version, held.version) > 0) {
        newest.set(parsed.brand, { version: parsed.version, permissions: parsed.permissions });
      }
    }
    return new PermissionCatalogue([...newest].map(([brand, { permissions }]) => PermissionCatalogue.validatePalettePermissions(brand, permissions)));
  }

  private add(permission: IPermissionDefinition): void {
    if (typeof permission.name !== 'string' || permission.name.length > 200 || !OPERATION_RE.test(permission.name)
      || typeof permission.title !== 'string' || !permission.title.trim() || permission.title.length > 160
      || typeof permission.about !== 'string' || !permission.about.trim() || permission.about.length > 2000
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
        allowances: ['content.read', 'content.edit', 'content.publish']
          .map((permission) => ({ permission, scopeId: COMMON_SCOPE })),
        includes: [],
      },
    ];
  }
}
