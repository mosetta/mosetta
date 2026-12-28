// The registry in memory — for unit tests and anything that needs a registry without a database.
// Single-threaded JS makes every operation atomic by construction.
import { PermissionCatalogue } from '@mosetta/content/access';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import { asAllowedRedirectOrigins, asDisabledDistributions, asPublicOrigin, asRetiredPaletteVersions, limitOf, OWNER, projectPrefix, subdomainIssue } from './model';
import type { IIdentity, IMember, IMembership, IPaletteRecord, IPerson, IProjectRecord, IProjectRole, IRoleGrant, IUserRecord, IUserRef, TProjectStatus } from './model';
import { MemoryExternalTileHostsStore } from './externalTileHosts';
import { MemoryProjectRuntimeContexts } from './runtimeContexts';
import { MemoryProjectMcpOverridesStore } from './mcpOverrides';
import { MemoryPaletteCapabilityStore } from './paletteCapabilities';
import { MemoryPaletteExtensionStore } from './paletteExtensions';
import { MemoryProjectDomainsStore } from './projectDomains';
import type { ICreateProjectInput, IProjectRegistry, IRegistryClock, TCreateProjectResult, TEnsurePaletteResult } from './registry';
import { ProjectRoleChanges } from './roleChanges';
import type { IProjectRoleState, IRoleActor, TRoleChange } from './roleChanges';
import { ProjectRoleRegistry } from './roleRegistry';
import type { TRoleMutationResult } from './roleRegistry';
import type { IProjectScope, IScopeFields, TScopeDeleteResult, TScopeWriteResult } from './scopes';
import { MemoryPaletteStore } from './memory/memoryPaletteStore';
import { MemoryScopeStore } from './memory/memoryScopeStore';
import { MemoryUserStore } from './memory/memoryUserStore';

const sortedGrants = (grants: readonly IRoleGrant[]): IRoleGrant[] => grants
  .map((grant) => ({ ...grant }))
  .sort((a, b) => a.roleId.localeCompare(b.roleId));

export interface IMemoryRegistryOptions extends IRegistryClock {
  /** People with no external identity yet; sign-in never claims them by a matching login. */
  readonly people?: readonly IPerson[];
}

export class MemoryRegistry implements IProjectRegistry {
  private readonly projects = new Map<string, IProjectRecord>();

  /** projectId -> userId -> roles held on the project */
  private readonly memberships = new Map<string, Map<string, IRoleGrant[]>>();

  /** Every role definition, by its stable ID. */
  private readonly ownRoles = new Map<string, Map<string, IProjectRole>>();

  private readonly roleRevisions = new Map<string, number>();

  private readonly now: () => string;

  private readonly newId: () => string;

  private readonly userStore: MemoryUserStore;

  private readonly paletteStore: MemoryPaletteStore;

  private readonly scopeStore: MemoryScopeStore;

  readonly externalTileHosts: MemoryExternalTileHostsStore;

  readonly paletteCapabilities = new MemoryPaletteCapabilityStore((id) => this.projects.get(id)?.status === 'active');

  readonly paletteExtensions: MemoryPaletteExtensionStore;

  readonly runtimeContexts = new MemoryProjectRuntimeContexts(this.projects, (id, actor) => this.ownsProject(id, actor));

  readonly mcpOverrides: MemoryProjectMcpOverridesStore;

  readonly domains: MemoryProjectDomainsStore;

  constructor({ now = () => new Date().toISOString(), newId = () => crypto.randomUUID(), people = [] }: IMemoryRegistryOptions = {}) {
    this.now = now;
    this.newId = newId;
    this.userStore = new MemoryUserStore({ now, newId, people });
    this.paletteStore = new MemoryPaletteStore({ now, newId, projects: this.projects });
    this.scopeStore = new MemoryScopeStore({ now, newId, roleRevisions: this.roleRevisions });
    this.externalTileHosts = new MemoryExternalTileHostsStore((id) => this.projects.has(id), now, newId);
    this.domains = new MemoryProjectDomainsStore((id) => this.projects.has(id), now, newId);
    this.paletteExtensions = new MemoryPaletteExtensionStore((id) => this.projects.get(id)?.status === 'active', now);
    this.mcpOverrides = new MemoryProjectMcpOverridesStore((id) => this.projects.get(id)?.status === 'active', now);
  }

  private hydrate(project: IProjectRecord | undefined): IProjectRecord | null {
    if (!project) return null;
    const externalTileHosts = this.externalTileHosts.listSync(project.id);
    const paletteCapabilities = this.paletteCapabilities.listSync(project.id);
    const disabledExtensions = this.paletteExtensions.disabledSync(project.id);
    const mcpOverrides = this.mcpOverrides.listSync(project.id);
    return {
      ...this.paletteStore.withPalettes(project),
      ...(externalTileHosts.length ? { externalTileHosts } : {}),
      ...(paletteCapabilities.length ? { paletteCapabilities } : {}),
      ...(disabledExtensions.length ? { disabledExtensions } : {}),
      ...(mcpOverrides.length ? { mcpOverrides } : {}),
    };
  }

  bySubdomain = (subdomain: string): Promise<IProjectRecord | null> => Promise.resolve(this.hydrate([...this.projects.values()].find((p) => p.subdomain === subdomain)));

  byCustomDomain = async (domain: string): Promise<IProjectRecord | null> => {
    const projectId = await this.domains.findVerifiedProjectId(domain);
    return projectId ? this.byId(projectId) : null;
  };

  byId = (id: string): Promise<IProjectRecord | null> => Promise.resolve(this.hydrate(this.projects.get(id)));

  byNamespace = (namespace: string): Promise<IProjectRecord | null> => Promise.resolve(this.hydrate([...this.projects.values()].find((p) => p.namespace === namespace)));

  /** Count universal ownership through includes too; invalid definitions never reduce a quota. */
  private ownsProject(projectId: string, userId: string): boolean {
    const roles = this.ownRoles.get(projectId);
    const visited = new Set<string>();
    const universal = (roleId: string): boolean => {
      if (visited.has(roleId)) return false;
      visited.add(roleId);
      const role = roles?.get(roleId);
      return !!role && (role.allowances.some((one) => one.permission === '*' && one.scopeId === '*') || role.includes.some(universal));
    };
    return (this.memberships.get(projectId)?.get(userId) ?? []).some(({ roleId }) => universal(roleId));
  }

  create(input: ICreateProjectInput): Promise<TCreateProjectResult> {
    const issue = subdomainIssue(input.subdomain);
    if (issue) return Promise.resolve({ ok: false, code: 'INVALID_SUBDOMAIN', message: issue });
    const user = this.userStore.get(input.owner.id);
    if (!user) return Promise.resolve({ ok: false, code: 'LIMIT_REACHED', message: 'nobody the platform knows — sign in again' });
    const owned = [...this.projects.keys()].filter((projectId) => this.ownsProject(projectId, user.id)).length;
    const limit = user.projectLimit ?? limitOf(input.newcomerLimit);
    if (owned >= limit) {
      return Promise.resolve({ ok: false, code: 'LIMIT_REACHED', message: `${user.login} may own ${limit} project(s)` });
    }
    const namespace = input.namespace ?? input.subdomain;
    if ([...this.projects.values()].some((p) => p.subdomain === input.subdomain || p.namespace === namespace)) {
      return Promise.resolve({ ok: false, code: 'SUBDOMAIN_TAKEN', message: `${input.subdomain} is taken` });
    }
    const id = this.newId();
    const project: IProjectRecord = {
      id,
      subdomain: input.subdomain,
      namespace,
      status: input.status ?? 'provisioning',
      ready: true,
      mode: input.mode ?? 'shared',
      storage: input.storage ?? { bucket: null, prefix: projectPrefix(id) },
      createdAt: this.now(),
      publicOrigin: null, disabledDistributions: [], retiredPaletteVersions: [], allowedRedirectOrigins: [], palettes: [], servedPalettes: [],
    };
    this.projects.set(id, project);
    this.memberships.set(id, new Map<string, IRoleGrant[]>([[user.id, [{ roleId: OWNER }]]]));
    this.ownRoles.set(id, new Map(new PermissionCatalogue().initialRoles(id).map((role) => [role.id, role])));
    this.roleRevisions.set(id, 1);
    this.scopeStore.initProject(id, project.createdAt);
    return Promise.resolve({ ok: true, project });
  }

  setStatus(id: string, status: TProjectStatus): Promise<boolean> {
    const project = this.projects.get(id);
    if (!project) return Promise.resolve(false);
    this.projects.set(id, { ...project, status });
    return Promise.resolve(true);
  }

  remove(id: string): Promise<boolean> {
    if (!this.projects.delete(id)) return Promise.resolve(false);
    this.runtimeContexts.clearProject(id);
    this.memberships.delete(id);
    this.ownRoles.delete(id);
    this.roleRevisions.delete(id);
    this.scopeStore.removeProject(id);
    this.paletteStore.removeProject(id);
    this.externalTileHosts.clearProject(id);
    this.paletteCapabilities.clearProject(id);
    this.paletteExtensions.clearProject(id);
    this.mcpOverrides.clearProject(id);
    this.domains.clearProject(id);
    return Promise.resolve(true);
  }

  palette = (brand: string): Promise<IPaletteRecord | null> => Promise.resolve(this.paletteStore.palette(brand));

  paletteById = (id: string): Promise<IPaletteRecord | null> => Promise.resolve(this.paletteStore.paletteById(id));

  scopes = (projectId: string): Promise<IProjectScope[]> => Promise.resolve(this.scopeStore.scopes(projectId));

  scope = (projectId: string, scopeId: string): Promise<IProjectScope | null> => Promise.resolve(this.scopeStore.scope(projectId, scopeId));

  createScope = (projectId: string, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult> => Promise.resolve(this.scopeStore.createScope(projectId, fields, accessRevision));

  updateScope(...args: [projectId: string, scopeId: string, revision: number, fields: IScopeFields, accessRevision?: number]): Promise<TScopeWriteResult> {
    const [projectId, scopeId, revision, fields, accessRevision] = args;
    return Promise.resolve(this.scopeStore.updateScope({ projectId, scopeId, revision, fields, accessRevision }));
  }

  deleteScope(...args: [projectId: string, scopeId: string, revision: number, accessRevision?: number]): Promise<TScopeDeleteResult> {
    const [projectId, scopeId, revision, accessRevision] = args;
    return Promise.resolve(this.scopeStore.deleteScope({ projectId, scopeId, revision, accessRevision }));
  }

  ensurePalette(
    ...args: [projectId: string, brand: string, paletteId?: string, options?: { readonly allowPlatformReserved?: boolean }]
  ): Promise<TEnsurePaletteResult> {
    return Promise.resolve(this.paletteStore.ensurePalette(...args));
  }

  async ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const project = this.projects.get(projectId);
    if (!project) return null;
    const ensured = await this.ensurePalette(projectId, project.namespace);
    return ensured.ok ? ensured.palette : null;
  }

  attachPalette = (projectId: string, brand: string, ownerSubdomain: string): Promise<boolean> => Promise.resolve(this.paletteStore.attachPalette(projectId, brand, ownerSubdomain));

  attachServed = (projectId: string, brand: string, servedBy: string): Promise<boolean> => Promise.resolve(this.paletteStore.attachServed(projectId, brand, servedBy));

  detachServed(projectId: string, brand: string): Promise<void> {
    this.paletteStore.detachServed(projectId, brand);
    return Promise.resolve();
  }

  private updateProjectField<T>(id: string, value: T | null, apply: (project: IProjectRecord, valid: T) => IProjectRecord): Promise<boolean> {
    const project = this.projects.get(id);
    if (!project || value === null) return Promise.resolve(false);
    this.projects.set(id, apply(project, value));
    return Promise.resolve(true);
  }

  setPublicOrigin(id: string, origin: string | null): Promise<boolean> {
    const project = this.projects.get(id);
    const value = origin === null ? null : asPublicOrigin(origin);
    if (!project || (origin !== null && value === null)) return Promise.resolve(false);
    this.projects.set(id, { ...project, publicOrigin: value });
    return Promise.resolve(true);
  }

  setDisabledDistributions(id: string, namespaces: readonly string[]): Promise<boolean> {
    return this.updateProjectField(id, asDisabledDistributions(namespaces), (p, disabledDistributions) => ({ ...p, disabledDistributions }));
  }

  setRetiredPaletteVersions(id: string, versions: readonly string[]): Promise<boolean> {
    return this.updateProjectField(id, asRetiredPaletteVersions(versions), (p, retiredPaletteVersions) => ({ ...p, retiredPaletteVersions }));
  }

  setAllowedRedirectOrigins(id: string, origins: readonly string[]): Promise<boolean> {
    return this.updateProjectField(id, asAllowedRedirectOrigins(origins), (p, allowedRedirectOrigins) => ({ ...p, allowedRedirectOrigins }));
  }

  listFor(user: IUserRef): Promise<IMembership[]> {
    const out: IMembership[] = [];
    for (const [id, members] of this.memberships) {
      const grants = members.get(user.id);
      const project = this.projects.get(id);
      if (grants?.length && project && project.status !== 'deleting' && project.status !== 'deleted' && !project.retired) {
        out.push({ project, grants: sortedGrants(grants) });
      }
    }
    return Promise.resolve(out.sort((a, b) => b.project.createdAt.localeCompare(a.project.createdAt) || a.project.subdomain.localeCompare(b.project.subdomain)));
  }

  members(projectId: string): Promise<IMember[]> {
    const members: IMember[] = [...(this.memberships.get(projectId) ?? [])].flatMap(([id, grants]) => {
      const user = this.userStore.get(id);
      return user ? sortedGrants(grants).map((grant) => ({ user: { id, via: user.via, login: user.login }, ...grant })) : [];
    });
    const key = (m: IMember): string => `${m.user.via}:${m.user.login}:${m.user.id}`;
    return Promise.resolve(members.sort((a, b) => key(a).localeCompare(key(b))));
  }

  roles(projectId: string): Promise<IProjectRole[]> {
    const roles = [...(this.ownRoles.get(projectId)?.values() ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    return Promise.resolve(roles.map((role) => ({ ...role, allowances: role.allowances.map((one) => ({ ...one })), includes: [...role.includes] })));
  }

  async roleState(projectId: string, candidates: readonly string[] = []): Promise<IProjectRoleState | null> {
    if (!this.projects.has(projectId)) return null;
    const members = [...(this.memberships.get(projectId) ?? [])].flatMap(([userId, held]) => held.map(({ roleId }) => ({ userId, roleId })));
    const relevant = new Set([...candidates, ...members.map(({ userId }) => userId)]);
    return { projectId, revision: this.roleRevisions.get(projectId)!, scopeIds: this.scopeStore.scopeIds(projectId), roles: await this.roles(projectId), members, humanIds: this.userStore.humanIdsFor(relevant), invitations: [] };
  }

  private commitRoles(projectId: string, revision: number, next: IProjectRoleState): Promise<boolean> {
    if (this.roleRevisions.get(projectId) !== revision || next.projectId !== projectId || next.revision !== revision + 1) return Promise.resolve(false);
    const state = ProjectRoleChanges.copy(next);
    const members = new Map<string, IRoleGrant[]>();
    for (const { userId, roleId } of state.members) members.set(userId, [...(members.get(userId) ?? []), { roleId }]);
    this.ownRoles.set(projectId, new Map(state.roles.map((role) => [role.id, role])));
    this.memberships.set(projectId, members);
    this.roleRevisions.set(projectId, state.revision);
    return Promise.resolve(true);
  }

  changeRoles(...args: [projectId: string, revision: number, actor: IRoleActor, change: TRoleChange, operations: readonly IOperationDefinition[]]): Promise<TRoleMutationResult> {
    const [projectId, revision, actor, change, operations] = args;
    const store = { read: (id: string, candidates?: readonly string[]) => this.roleState(id, candidates), commit: (id: string, at: number, next: IProjectRoleState) => this.commitRoles(id, at, next) };
    return new ProjectRoleRegistry(store, operations).change(projectId, revision, actor, change);
  }

  signIn = (identity: IIdentity): Promise<IUserRecord> => Promise.resolve(this.userStore.signIn(identity));

  personAt = (issuer: string, login: string): Promise<IUserRecord> => Promise.resolve(this.userStore.personAt(issuer, login));

  user = (user: IUserRef): Promise<IUserRecord | null> => Promise.resolve(this.userStore.user(user));

  setProjectLimit = (user: IUserRef, limit: number): Promise<IUserRecord | null> => Promise.resolve(this.userStore.setProjectLimit(user, limit));
}
