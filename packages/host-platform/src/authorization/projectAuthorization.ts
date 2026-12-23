import { IdentityError, IdentityRedirects, ProjectAccessRevisions } from '@mosetta/identity';
import type { IIdentityConsentSource, IIdentityConsentTemplate, IProjectAuthorizationSnapshot, IProjectAuthorizationSource } from '@mosetta/identity';
import { AccessPolicy, ProjectAllowances, RolePolicy } from '@mosetta/identity/authorization';
import { ACCOUNT_PROJECT_ID, ACCOUNT_SITE_CREATE_PERMISSION } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRegistry } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import type { ProjectPermissionCatalogues, TPermissionIndexCheck } from '../permissions/projectPermissions';

export interface IAccountCreatePolicy {
  /** Returns true when the person has a confirmed external identity (`identities.subject IS NOT NULL`). */
  isHuman(personId: string): Promise<boolean>;
}

export interface IIdentityConsentOrigins {
  readonly projectsDomain: string;
  readonly platformDomain: string | null;
  readonly cabinetOrigin: string | null;
}

export interface IProjectAuthorizationBinding {
  /** Private fresh primary-source materialization for mutations; no consumer cache. */
  mutationSnapshot?(personId: string, projectId: string): Promise<IProjectAuthorizationSnapshot>;
  snapshot(personId: string, projectId: string, fresh: boolean): Promise<IProjectAuthorizationSnapshot>;
  consentTemplates(personId: string, resource?: string): Promise<readonly IIdentityConsentTemplate[]>;
  browserOrigin(origin: string, projectId?: string): Promise<boolean>;
}

/** Where a project is served: shared ones under the projects' domain, dedicated ones under the platform's. */
export function projectHostOf(project: Pick<IProjectRecord, 'subdomain' | 'mode'>, domains: Pick<IIdentityConsentOrigins, 'projectsDomain' | 'platformDomain'>): string {
  return project.mode === 'dedicated' && domains.platformDomain
    ? `${project.subdomain}.${domains.platformDomain}`
    : `${project.subdomain}.${domains.projectsDomain}`;
}

/** The identity service reads the primary registry, preserving catalogue age in its result. */
export class RegistryProjectAuthorization implements IProjectAuthorizationSource {
  private readonly indexCheck?: TPermissionIndexCheck;

  private readonly registry: IProjectRegistry;

  private readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];

  private readonly catalogues: ProjectPermissionCatalogues;

  private readonly now: () => number;

  private readonly accountCreate?: IAccountCreatePolicy;

  constructor(
    ...args: [
      registry: IProjectRegistry,
      providers: (project: IProjectRecord) => readonly IStoreConnector[],
      catalogues: ProjectPermissionCatalogues,
      now?: () => number,
      accountCreate?: IAccountCreatePolicy,
      indexCheck?: TPermissionIndexCheck,
    ]
  ) {
    const [registry, providers, catalogues, now = Date.now, accountCreate, indexCheck] = args;
    this.indexCheck = indexCheck;
    this.registry = registry;
    this.providers = providers;
    this.catalogues = catalogues;
    this.now = now;
    this.accountCreate = accountCreate;
  }

  async read(personId: string, projectId: string, fresh: boolean): Promise<IProjectAuthorizationSnapshot> {
    const started = this.now();
    try {
      if (projectId === ACCOUNT_PROJECT_ID && this.accountCreate) {
        const human = await this.accountCreate.isHuman(personId);
        return {
          projectId: ACCOUNT_PROJECT_ID,
          accessRevision: 1,
          scopeIds: [],
          may: human ? [{ projectId: ACCOUNT_PROJECT_ID, permission: ACCOUNT_SITE_CREATE_PERMISSION, scopeId: '*' }] : [],
          operations: [{ name: ACCOUNT_SITE_CREATE_PERMISSION, target: 'project' }],
          checkedAtMs: started,
          expiresAtMs: Number.MAX_SAFE_INTEGER,
        };
      }
      const [state, project] = await Promise.all([this.registry.roleState(projectId, [personId]), this.registry.byId(projectId)]);
      if (!state || !project || project.status !== 'active' || project.ready !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const accessRevision = ProjectAccessRevisions.require(state.revision);
      const catalogue = await this.catalogues.snapshot(this.providers(project), project.disabledDistributions, fresh, undefined, this.indexCheck);
      const roles = new RolePolicy(projectId, state.roles, state.scopeIds, catalogue.entries);
      const may = state.humanIds.includes(personId)
        ? roles.expand(state.members.filter((one) => one.userId === personId).map(({ roleId }) => ({ roleId }))) : [];
      return {
        projectId,
        accessRevision,
        scopeIds: [...state.scopeIds],
        may,
        operations: catalogue.entries.map(({ name, target }) => ({ name, target })),
        checkedAtMs: Math.min(started, catalogue.checkedAtMs),
        expiresAtMs: catalogue.expiresAtMs ?? Number.MAX_SAFE_INTEGER,
      };
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}

const CONSENT_PROJECT_CONCURRENCY = 8;

/** Derives selectable role snapshots and trusted browser origins from the primary project registry. */
export class RegistryIdentityConsent implements IIdentityConsentSource {
  private readonly registry: IProjectRegistry;

  private readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];

  private readonly catalogues: ProjectPermissionCatalogues;

  private readonly origins: IIdentityConsentOrigins;

  private readonly accountCreate?: IAccountCreatePolicy;

  constructor(
    ...args: [
      registry: IProjectRegistry,
      providers: (project: IProjectRecord) => readonly IStoreConnector[],
      catalogues: ProjectPermissionCatalogues,
      origins: IIdentityConsentOrigins,
      accountCreate?: IAccountCreatePolicy,
    ]
  ) {
    const [registry, providers, catalogues, origins, accountCreate] = args;
    this.registry = registry;
    this.providers = providers;
    this.catalogues = catalogues;
    this.origins = origins;
    this.accountCreate = accountCreate;
  }

  private originsFor(project: IProjectRecord): readonly string[] {
    return ['https://' + projectHostOf(project, this.origins), ...(project.publicOrigin ? [project.publicOrigin] : [])];
  }

  private resourceOrigin(resource: string | undefined): string | null {
    if (resource === undefined) return null;
    if (!IdentityRedirects.valid(resource)) throw new IdentityError('INVALID_REQUEST');
    return new URL(resource).origin;
  }

  private globalResource(origin: string | null): boolean {
    return origin === null || origin === this.origins.cabinetOrigin
      || !!this.origins.platformDomain && origin === 'https://api.' + this.origins.platformDomain;
  }

  private async projectTemplates(personId: string, project: IProjectRecord): Promise<IIdentityConsentTemplate[]> {
    const state = await this.registry.roleState(project.id, [personId]);
    if (!state || !state.humanIds.includes(personId)) return [];
    const catalogue = await this.catalogues.snapshot(this.providers(project), project.disabledDistributions, true);
    const roles = new RolePolicy(project.id, state.roles, state.scopeIds, catalogue.entries);
    const policy = new AccessPolicy(project.id, state.scopeIds);
    const current = { may: roles.expand(state.members.filter((one) => one.userId === personId).map(({ roleId }) => ({ roleId }))) };
    const templates: IIdentityConsentTemplate[] = [];
    for (const role of state.roles) {
      const may = policy.snapshot({ may: roles.expand([{ roleId: role.id }]) }, catalogue.entries);
      if (!may.length || !policy.covers(current, may)) continue;
      templates.push({ id: JSON.stringify([project.id, role.id]), name: role.title, projectId: project.id, projectName: project.subdomain, may });
    }
    return templates;
  }

  async templates(personId: string, resource?: string): Promise<readonly IIdentityConsentTemplate[]> {
    if (!ProjectAllowances.isId(personId)) throw new IdentityError('INVALID_REQUEST');
    const origin = this.resourceOrigin(resource);
    try {
      const templates: IIdentityConsentTemplate[] = [];
      if (this.accountCreate && this.globalResource(origin) && await this.accountCreate.isHuman(personId)) {
        templates.push({
          id: JSON.stringify([ACCOUNT_PROJECT_ID, 'site-create']),
          name: 'Create sites',
          projectId: ACCOUNT_PROJECT_ID,
          projectName: 'Account',
          may: [{ projectId: ACCOUNT_PROJECT_ID, permission: ACCOUNT_SITE_CREATE_PERMISSION, scopeId: '*' }],
        });
      }
      const memberships = await this.registry.listFor({ id: personId });
      const candidates = memberships.filter(({ project }) => (
        project.status === 'active'
        && !project.retired
        && (this.globalResource(origin) || this.originsFor(project).includes(origin!))
      ));
      for (let i = 0; i < candidates.length; i += CONSENT_PROJECT_CONCURRENCY) {
        const batch = candidates.slice(i, i + CONSENT_PROJECT_CONCURRENCY);
        const batchTemplates = await Promise.all(batch.map(async (membership) => {
          // Membership lists discover projects only; current records and roles authorize the proposal.
          const project = await this.registry.byId(membership.project.id);
          if (!project || project.status !== 'active' || project.retired || (!this.globalResource(origin) && !this.originsFor(project).includes(origin!))) {
            return [] as IIdentityConsentTemplate[];
          }
          return this.projectTemplates(personId, project);
        }));
        for (const list of batchTemplates) {
          templates.push(...list);
          if (templates.length > 256) throw new IdentityError('INVALID_REQUEST');
        }
      }
      return templates;
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async browser(origin: string, projectId?: string): Promise<boolean> {
    if (!IdentityRedirects.valid(origin) || new URL(origin).origin !== origin) return false;
    if (projectId === undefined) return origin === this.origins.cabinetOrigin;
    if (!ProjectAllowances.isId(projectId)) return false;
    try {
      const project = await this.registry.byId(projectId);
      return !!project && project.status === 'active' && this.originsFor(project).includes(origin);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
