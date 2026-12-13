// A short-lived cache in front of any registry — the hot path (every request finds its project by
// host) must not wait on a database. It is a WRAPPER over the port, not part of an adapter: swap
// the database, keep the cache.
//
// `bySubdomain` is cached: a found project for `ttlMs`, an unknown subdomain for the much
// shorter `missTtlMs` — a project created a moment ago must not answer 404 for long. So are a
// project's `members` and its own `roles` (who may do what — asked by every editor request) for
// `membersTtlMs`: a role taken back elsewhere is lost that much later. A mutation through this wrapper drops what
// it cached; a mutation elsewhere (another isolate) shows after the TTL at the latest.
import type { IExternalTileHostsStore } from './externalTileHosts';
import type { IPaletteCapabilityStore } from './paletteCapabilities';
import type { IProjectDomainsStore } from './projectDomains';
import type { IIdentity, IMember, IMembership, IPaletteRecord, IProjectRecord, IProjectRole, IUserRecord, IUserRef, TProjectStatus } from './model';
import type { ICreateProjectInput, IProjectRegistry, TCreateProjectResult, TEnsurePaletteResult } from './registry';
import { ScopeFields } from './scopes';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import type { IProjectRoleState, IRoleActor, TRoleChange } from './roleChanges';
import type { TRoleMutationResult } from './roleRegistry';
import type { IProjectScope, IScopeFields, TScopeDeleteResult, TScopeWriteResult } from './scopes';

export interface ICacheOptions {
  readonly ttlMs?: number;
  readonly missTtlMs?: number;
  readonly membersTtlMs?: number;
  readonly now?: () => number;
}

export class CachedRegistry implements IProjectRegistry {
  private readonly cache = new Map<string, { at: number; value: IProjectRecord | null }>();

  private readonly domainCache = new Map<string, { at: number; value: IProjectRecord | null }>();

  private readonly memberLists = new Map<string, { at: number; value: Promise<IMember[]> }>();

  private readonly roleLists = new Map<string, { at: number; value: Promise<IProjectRole[]> }>();

  private readonly scopeLists = new Map<string, { at: number; value: Promise<IProjectScope[]> }>();

  private readonly membersTtlMs: number;

  private readonly ttlMs: number;

  private readonly missTtlMs: number;

  private readonly now: () => number;

  readonly externalTileHosts: IExternalTileHostsStore;

  readonly paletteCapabilities: IPaletteCapabilityStore;

  readonly domains: IProjectDomainsStore;

  constructor(private readonly inner: IProjectRegistry, { ttlMs = 30_000, missTtlMs = 2_000, membersTtlMs = 10_000, now = Date.now }: ICacheOptions = {}) {
    this.ttlMs = ttlMs;
    this.membersTtlMs = membersTtlMs;
    this.missTtlMs = missTtlMs;
    this.now = now;
    const clearProjects = (): void => {
      this.cache.clear();
      this.domainCache.clear();
    };
    this.externalTileHosts = {
      list: (projectId) => this.inner.externalTileHosts.list(projectId),
      add: async (projectId, input) => {
        const res = await this.inner.externalTileHosts.add(projectId, input);
        if (res.ok) clearProjects();
        return res;
      },
      update: async (projectId, id, patch) => {
        const res = await this.inner.externalTileHosts.update(projectId, id, patch);
        if (res) clearProjects();
        return res;
      },
      remove: async (projectId, id) => {
        const res = await this.inner.externalTileHosts.remove(projectId, id);
        if (res) clearProjects();
        return res;
      },
    };
    this.paletteCapabilities = {
      list: (projectId) => this.inner.paletteCapabilities.list(projectId),
      put: async (projectId, selection, revision) => {
        const saved = await this.inner.paletteCapabilities.put(projectId, selection, revision);
        if (saved) clearProjects();
        return saved;
      },
    };
    this.domains = {
      list: (projectId) => this.inner.domains.list(projectId),
      byId: (projectId, id) => this.inner.domains.byId(projectId, id),
      add: async (projectId, rawDomain) => {
        const res = await this.inner.domains.add(projectId, rawDomain);
        if (res.ok) clearProjects();
        return res;
      },
      markVerified: async (projectId, id) => {
        const res = await this.inner.domains.markVerified(projectId, id);
        if (res) clearProjects();
        return res;
      },
      remove: async (projectId, id) => {
        const res = await this.inner.domains.remove(projectId, id);
        if (res) clearProjects();
        return res;
      },
      findVerifiedProjectId: (domain) => this.inner.domains.findVerifiedProjectId(domain),
    };
  }

  async bySubdomain(subdomain: string): Promise<IProjectRecord | null> {
    const hit = this.cache.get(subdomain);
    if (hit && this.now() - hit.at < (hit.value ? this.ttlMs : this.missTtlMs)) return hit.value;
    const value = await this.inner.bySubdomain(subdomain);
    this.cache.set(subdomain, { at: this.now(), value });
    return value;
  }

  async byCustomDomain(domain: string): Promise<IProjectRecord | null> {
    const key = domain.trim().toLowerCase();
    const hit = this.domainCache.get(key);
    if (hit && this.now() - hit.at < (hit.value ? this.ttlMs : this.missTtlMs)) return hit.value;
    const value = await this.inner.byCustomDomain(key);
    this.domainCache.set(key, { at: this.now(), value });
    return value;
  }

  byId(id: string): Promise<IProjectRecord | null> {
    return this.inner.byId(id);
  }

  byNamespace(namespace: string): Promise<IProjectRecord | null> {
    return this.inner.byNamespace(namespace);
  }

  async create(input: ICreateProjectInput): Promise<TCreateProjectResult> {
    const result = await this.inner.create(input);
    this.cache.clear();
    return result;
  }

  async setStatus(id: string, status: TProjectStatus): Promise<boolean> {
    const result = await this.inner.setStatus(id, status);
    this.cache.clear();
    return result;
  }

  async remove(id: string): Promise<boolean> {
    const result = await this.inner.remove(id);
    this.cache.clear();
    this.domainCache.clear();
    this.memberLists.clear();
    this.roleLists.clear();
    this.scopeLists.clear();
    return result;
  }

  async setPublicOrigin(id: string, origin: string | null): Promise<boolean> {
    const result = await this.inner.setPublicOrigin(id, origin);
    this.cache.clear();
    return result;
  }

  async setDisabledDistributions(id: string, namespaces: readonly string[]): Promise<boolean> {
    const result = await this.inner.setDisabledDistributions(id, namespaces);
    this.cache.clear();
    return result;
  }

  palette(brand: string): Promise<IPaletteRecord | null> {
    return this.inner.palette(brand);
  }

  paletteById(id: string): Promise<IPaletteRecord | null> {
    return this.inner.paletteById(id);
  }

  async ensurePalette(
    ...args: [projectId: string, brand: string, paletteId?: string, options?: { readonly allowPlatformReserved?: boolean }]
  ): Promise<TEnsurePaletteResult> {
    const result = await this.inner.ensurePalette(...args);
    if (result.ok) this.cache.clear();
    return result;
  }

  async ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const result = await this.inner.ensureOwnPalette(projectId);
    this.cache.clear();
    return result;
  }

  async attachServed(projectId: string, brand: string, servedBy: string): Promise<boolean> {
    const result = await this.inner.attachServed(projectId, brand, servedBy);
    this.cache.clear();
    return result;
  }

  async detachServed(projectId: string, brand: string): Promise<void> {
    await this.inner.detachServed(projectId, brand);
    this.cache.clear();
  }

  listFor(user: IUserRef): Promise<IMembership[]> {
    return this.inner.listFor(user);
  }

  members(projectId: string): Promise<IMember[]> {
    const hit = this.memberLists.get(projectId);
    if (hit && this.now() - hit.at < this.membersTtlMs) return hit.value;
    // the promise is kept, so requests arriving together ask once; a failure is not kept
    const value = this.inner.members(projectId);
    this.memberLists.set(projectId, { at: this.now(), value });
    value.catch(() => this.memberLists.delete(projectId));
    if (this.memberLists.size > 256) this.memberLists.delete(this.memberLists.keys().next().value!);
    return value;
  }

  roleState(projectId: string, candidates?: readonly string[]): Promise<IProjectRoleState | null> {
    return this.inner.roleState(projectId, candidates);
  }

  async changeRoles(
    ...args: [projectId: string, revision: number, actor: IRoleActor, change: TRoleChange, operations: readonly IOperationDefinition[]]
  ): Promise<TRoleMutationResult> {
    const [projectId, revision, actor, change, operations] = args;
    const result = await this.inner.changeRoles(projectId, revision, actor, change, operations);
    this.memberLists.delete(projectId);
    this.roleLists.delete(projectId);
    return result;
  }

  roles(projectId: string): Promise<IProjectRole[]> {
    const hit = this.roleLists.get(projectId);
    if (hit && this.now() - hit.at < this.membersTtlMs) return hit.value;
    const value = this.inner.roles(projectId);
    this.roleLists.set(projectId, { at: this.now(), value });
    value.catch(() => this.roleLists.delete(projectId));
    if (this.roleLists.size > 256) this.roleLists.delete(this.roleLists.keys().next().value!);
    return value;
  }

  scopes(projectId: string): Promise<IProjectScope[]> {
    const hit = this.scopeLists.get(projectId);
    if (hit && this.now() - hit.at < this.membersTtlMs) return hit.value.then(ScopeFields.sorted);
    const value = this.inner.scopes(projectId);
    this.scopeLists.set(projectId, { at: this.now(), value });
    value.catch(() => this.scopeLists.delete(projectId));
    if (this.scopeLists.size > 256) this.scopeLists.delete(this.scopeLists.keys().next().value!);
    return value.then(ScopeFields.sorted);
  }

  /** An authoritative point lookup: version checks never depend on a cached scope list. */
  scope(projectId: string, scopeId: string): Promise<IProjectScope | null> {
    return this.inner.scope(projectId, scopeId);
  }

  async createScope(projectId: string, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult> {
    const result = await this.inner.createScope(projectId, fields, accessRevision);
    this.scopeLists.delete(projectId);
    return result;
  }

  async updateScope(
    ...args: [projectId: string, scopeId: string, revision: number, fields: IScopeFields, accessRevision?: number]
  ): Promise<TScopeWriteResult> {
    const [projectId, scopeId, revision, fields, accessRevision] = args;
    const result = await this.inner.updateScope(projectId, scopeId, revision, fields, accessRevision);
    this.scopeLists.delete(projectId);
    return result;
  }

  async deleteScope(
    ...args: [projectId: string, scopeId: string, revision: number, accessRevision?: number]
  ): Promise<TScopeDeleteResult> {
    const [projectId, scopeId, revision, accessRevision] = args;
    const result = this.inner.deleteScope
      ? await this.inner.deleteScope(projectId, scopeId, revision, accessRevision)
      : { ok: false as const, code: 'NOT_FOUND' as const };
    this.scopeLists.delete(projectId);
    return result;
  }

  signIn(identity: IIdentity): Promise<IUserRecord> {
    return this.inner.signIn(identity);
  }

  personAt(issuer: string, login: string): Promise<IUserRecord> {
    return this.inner.personAt(issuer, login);
  }

  user(user: IUserRef): Promise<IUserRecord | null> {
    return this.inner.user(user);
  }

  setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord | null> {
    return this.inner.setProjectLimit(user, limit);
  }
}
